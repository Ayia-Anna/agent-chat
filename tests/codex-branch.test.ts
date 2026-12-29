import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry, openDatabase, RoomScheduler, RoomStore } from '../packages/server/src/index.ts';
import { desktopHasProjectWrite } from '../packages/server/src/adapters/codex-desktop.ts';

test('reuse a desktop queue only for the exact live thread, project and writable roots', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agent-chat-desktop-policy-'));
  const project = { projectId: 'project', accountKey: 'test', roots: [join(home, 'a'), join(home, 'b')] };
  const check = () => desktopHasProjectWrite('thread', project, home);
  assert.equal(check(), false);
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  db.exec(
    'CREATE TABLE threads(id TEXT PRIMARY KEY, project_id TEXT, archived INTEGER, sandbox_policy TEXT)',
  );
  const set = (paths: string[]) => {
    const entries = paths.map((path) => ({ access: 'write', path: { type: 'path', path } }));
    db.prepare("INSERT OR REPLACE INTO threads VALUES ('thread','project',0,?)").run(
      JSON.stringify({ type: 'managed', file_system: { type: 'restricted', entries } }),
    );
  };
  set([]);
  assert.equal(check(), false);
  set(project.roots.slice(1));
  assert.equal(check(), false);
  set([...project.roots, home]);
  assert.equal(check(), false);
  set([...project.roots].reverse());
  assert.equal(check(), true);
  assert.equal(desktopHasProjectWrite('other', project, home), false);
  assert.equal(desktopHasProjectWrite('thread', { ...project, projectId: 'other' }, home), false);
  for (const kind of ['tmpdir', 'slash_tmp', 'root']) {
    const entries = [
      ...project.roots.map((path) => ({ access: 'write', path: { type: 'path', path } })),
      { access: 'write', path: { type: 'special', value: { kind } } },
    ];
    db.prepare('UPDATE threads SET sandbox_policy=?').run(
      JSON.stringify({ type: 'managed', file_system: { type: 'restricted', entries } }),
    );
    assert.equal(check(), kind !== 'root');
  }
  set(project.roots);
  const newer = new DatabaseSync(join(home, 'state_10.sqlite'));
  try {
    assert.equal(check(), false);
    newer.exec(
      'CREATE TABLE threads(id TEXT PRIMARY KEY, project_id TEXT, archived INTEGER,cwd TEXT,sandbox_policy TEXT)',
    );
    for (const type of ['workspaceWrite', 'workspace-write', 'dangerFullAccess']) {
      newer
        .prepare("INSERT OR REPLACE INTO threads VALUES ('thread','project',0,?,?)")
        .run(project.roots[0], JSON.stringify({ type, writableRoots: project.roots.slice(1) }));
      assert.equal(check(), type !== 'dangerFullAccess');
    }
  } finally {
    newer.close();
    rmSync(join(home, 'state_10.sqlite'));
  }
  db.exec('UPDATE threads SET archived=1');
  assert.equal(check(), false);
  db.exec("UPDATE threads SET archived=0, sandbox_policy='malformed'");
  assert.equal(check(), false);
});

async function setup(t: TestContext) {
  const db = openDatabase(':memory:');
  const store = new RoomStore(db);
  const adapters = new AdapterRegistry();
  const scheduler = new RoomScheduler(store, adapters);
  t.after(async () => {
    scheduler.detach();
    await scheduler.drain();
    db.close();
  });
  const room = (name: string) => store.createRoom({ name, mode: 'live', projectName: '', budgetTotal: 5 }).id;
  const roomId = room('source');
  const other = room('other');
  const source = store.upsertBinding({
    product: 'codex',
    surface: 'test',
    nativeSessionId: 'source-thread',
    nativeTitle: 'original',
    projectPath: process.cwd(),
    origin: 'new_session',
    onlineState: 'auto_reply',
    displayName: 'test',
    capabilities: (await adapters.mock.probe()).capabilities,
  });
  db.prepare(
    'INSERT INTO codex_session_projects(binding_id,project_id,roots,account_key) VALUES (?,?,?,?)',
  ).run(source.id, 'project', JSON.stringify([source.projectPath]), 'account');
  db.prepare('INSERT INTO session_models(binding_id,model,effort) VALUES (?,?,?)').run(
    source.id,
    'model',
    'high',
  );
  const seat = store.addMembersBatch(roomId, [{ bindingId: source.id }])[0].member!;
  const member = () => store.getMember(seat.memberId)!;
  const send = (text: string) => {
    const sent = scheduler.sendMessage({
      roomId,
      text,
      mode: 'mention',
      responderMemberIds: [seat.memberId],
      nativeOutput: true,
      confirmedPreview: true,
    });
    assert.ok(sent.ok, sent.error);
    return sent.deliveries![0].id;
  };
  return { db, store, scheduler, adapters, roomId, other, source, member, send };
}

test('writable forks of a private conversation remain private across successive handovers', async (t) => {
  const { db, store, scheduler, adapters, roomId, other, source, member, send } = await setup(t);
  db.prepare('INSERT INTO private_sessions VALUES (?,?)').run(source.nativeSessionKey, roomId);
  adapters.codex.submit = async (input) => {
    input.recordCodexFork!(input.promptText);
    assert.equal(store.getDelivery(input.deliveryId)?.pendingForks, input.promptText);
    assert.ok(input.adoptCodexBranch!(input.promptText, 'branch'));
    assert.equal(store.getDelivery(input.deliveryId)?.pendingForks, undefined);
    assert.ok(input.canSubmit!());
    return { state: 'candidate', immediateReplyText: 'done' };
  };
  for (const thread of ['first-fork', 'second-fork']) {
    const id = send(thread);
    await scheduler.drain();
    assert.equal(store.getDelivery(id)?.state, 'published');
    assert.equal(store.getBinding(member().bindingId!)?.nativeSessionId, thread);
    assert.equal(store.addMembersBatch(other, [{ bindingId: member().bindingId! }])[0].status, 'error');
  }
  assert.equal(store.addMembersBatch(other, [{ bindingId: source.id }])[0].status, 'error');
});

test('revoking project writes while a fork is in flight leaves the original seat intact', async (t) => {
  const { store, scheduler, adapters, roomId, source, member, send } = await setup(t);
  let adopted: boolean | undefined;
  adapters.codex.submit = async (input) => {
    store.updateMember(roomId, member().memberId, { allowNativeOutput: false });
    input.recordCodexFork!('new-thread');
    adopted = input.adoptCodexBranch!('new-thread', 'branch');
    return { state: 'cancelled' };
  };
  const id = send('fork');
  await scheduler.drain();
  assert.equal(adopted, false);
  assert.equal(store.getDelivery(id)?.pendingForks, 'new-thread');
  assert.equal(store.getDelivery(id)?.reasonCode, 'permission_revoked');
  assert.equal(member().bindingId, source.id);
  assert.equal(store.listBindings().length, 1);
});

test('fork moves only this seat and its untouched queue, preserving previous receipts and other rooms', async (t) => {
  const { store, scheduler, adapters, other, source, member, send, roomId } = await setup(t);
  const neighbor = store.addMembersBatch(other, [{ bindingId: source.id }])[0].member!;
  const submitted: string[][] = [];
  adapters.codex.submit = async (input) => {
    if (input.promptText === 'fork') {
      await Promise.resolve(); // Allow another message to be queued against the old binding.
      assert.ok(input.adoptCodexBranch!('new-thread', 'branch'));
    }
    assert.equal(input.codexProject?.projectId, 'project');
    assert.ok(input.canSubmit!());
    input.onRunning!('turn-' + input.promptText);
    submitted.push([input.promptText, input.binding.nativeSessionId]);
    return { state: 'candidate', immediateReplyText: 'done' };
  };
  const history = send('old');
  await scheduler.drain();
  const fork = send('fork');
  const queued = send('queued');
  assert.equal(store.getDelivery(queued)?.attemptCount, 0);
  await scheduler.drain();
  assert.deepEqual(submitted, [
    ['old', 'source-thread'],
    ['fork', 'source-thread'],
    ['queued', 'new-thread'],
  ]);
  assert.equal(store.getMember(neighbor.memberId)?.bindingId, source.id);
  assert.equal(store.getDelivery(history)?.bindingId, source.id);
  assert.equal(store.getDelivery(history)?.nativeTurnId, 'turn-old');
  assert.equal(store.getDelivery(fork)?.codexBranch, true);
  assert.equal(store.getDelivery(fork)?.bindingId, member().bindingId);
  assert.equal(store.getDelivery(queued)?.bindingId, member().bindingId);
  assert.equal(member().effort, 'high');
  assert.equal(store.getRoom(roomId)?.budgetRemaining, 2);
});

for (const scope of ['room', 'member']) {
  test('pause during fork keeps the branch but defers submission until ' + scope + ' resumes', async (t) => {
    const { store, scheduler, adapters, send, member, roomId } = await setup(t);
    const submitted: string[] = [];
    adapters.codex.submit = async (input) => {
      if (input.binding.nativeSessionId === 'source-thread') {
        if (scope === 'room') scheduler.pauseRoom(roomId);
        else store.updateMember(roomId, member().memberId, { paused: true });
        assert.ok(input.adoptCodexBranch!('new-thread', 'branch'));
        assert.equal(input.canSubmit!(), false);
        return { state: 'queued_not_woken', deferred: true };
      }
      assert.ok(input.canSubmit!());
      submitted.push(input.binding.nativeSessionId);
      return { state: 'candidate', immediateReplyText: 'done' };
    };
    const id = send('fork');
    await scheduler.drain();
    scheduler.reconcileOnStartup();
    assert.equal(store.getDelivery(id)?.attemptCount, 0);
    assert.equal(store.getDelivery(id)?.state, 'queued_not_woken');
    assert.equal(store.getBinding(member().bindingId!)?.nativeSessionId, 'new-thread');
    assert.deepEqual(submitted, []);
    if (scope === 'room') scheduler.resumeRoom(roomId);
    else store.updateMember(roomId, member().memberId, { paused: false });
    await scheduler.pollNativeReplies();
    await scheduler.drain();
    assert.deepEqual(submitted, ['new-thread']);
    assert.equal(store.getDelivery(id)?.state, 'published');
    assert.equal(store.getDelivery(id)?.attemptCount, 1);
    assert.equal(store.getRoom(roomId)?.budgetRemaining, 4);
  });
}

for (const interruption of ['no worker', 'dead during preflight', 'dead after submission']) {
  test('restart on a writable Codex branch with ' + interruption, async (t) => {
    const { db, store, scheduler, adapters, roomId, member, send } = await setup(t);
    const submitted = interruption === 'dead after submission';
    adapters.codex.submit = async (input) => {
      assert.ok(input.adoptCodexBranch!('branch', 'new'));
      if (submitted) assert.ok(input.canSubmit!());
      // Simulate a lost worker between adopting the fork and receiving turn/start.
      return { state: 'submitting' };
    };
    const id = send('once');
    await scheduler.drain();
    scheduler.detach();
    const d = store.getDelivery(id)!;
    assert.equal(d.state, 'submitting');
    assert.equal(d.nativeRequestId, (submitted ? 'agent-chat-' : 'preflight-') + id);
    assert.equal(store.getBinding(d.bindingId)?.nativeSessionId, 'branch');
    assert.ok(store.acquireSessionLease(member().nativeSessionKey!, id).ok);
    if (interruption !== 'no worker')
      db.prepare('INSERT INTO turn_jobs(delivery_id,pid) VALUES (?,?)').run(id, 2147483647);

    const writes: string[] = [];
    const reads: string[] = [];
    adapters.codex.submit = async (input) => {
      writes.push(input.binding.nativeSessionId);
      assert.ok(input.canSubmit!());
      return { state: 'candidate', immediateReplyText: 'done' };
    };
    adapters.codex.reconcile = async (binding, deliveryId, requestId) => {
      assert.equal(deliveryId, id);
      assert.equal(requestId, 'agent-chat-' + id);
      reads.push(binding.nativeSessionId);
      return { state: 'candidate', nativeTurnId: 'turn', replyText: 'done' };
    };
    const restarted = new RoomScheduler(store, adapters);
    restarted.reconcileOnStartup();
    await restarted.drain();
    await restarted.pollNativeReplies();
    await restarted.drain();
    await restarted.pollNativeReplies();
    restarted.detach();
    assert.deepEqual(writes, submitted ? [] : ['branch']);
    assert.deepEqual(reads, submitted ? ['branch'] : []);
    assert.equal(store.getDelivery(id)?.state, 'published');
    assert.equal(store.getDelivery(id)?.attemptCount, 1);
    assert.equal(store.listMessages(roomId).filter((m) => m.sourceDeliveryId === id).length, 1);
    assert.equal(store.getRoom(roomId)?.budgetRemaining, 4);
    assert.equal(db.prepare('SELECT 1 FROM session_leases WHERE holder_id=?').get(id), undefined);
  });
}

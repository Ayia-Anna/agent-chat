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
  return { db, store, scheduler, adapters, roomId, source, member, send };
}

test('waiting for project writes stays on the original thread and preserves historic fork receipts', async (t) => {
  const { db, store, scheduler, adapters, source, send } = await setup(t);
  adapters.codex.submit = async (input) => {
    input.onCodexWait!('codex_write');
    const waiting = store.getDelivery(input.deliveryId)!;
    assert.equal(waiting.reasonCode, 'codex_write');
    assert.equal(waiting.bindingId, source.id);
    assert.equal(waiting.nativeRequestId, 'preflight-' + waiting.id);
    assert.ok(input.canSubmit!());
    return { state: 'candidate', immediateReplyText: 'done' };
  };
  const id = send('write');
  await scheduler.drain();
  assert.equal(store.getDelivery(id)?.state, 'published');
  assert.equal(store.getDelivery(id)?.reasonCode, null);
  db.prepare('INSERT INTO codex_branches VALUES (?,?)').run(id, source.id);
  assert.equal(store.getDelivery(id)?.codexBranch, true);
});

test('persistent desktop lock refunds the reservation and releases the next message', async (t) => {
  const { store, scheduler, adapters, send, roomId } = await setup(t);
  let calls = 0;
  adapters.codex.submit = async (input) => {
    if (!calls++) {
      input.onCodexWait!('codex_write');
      return { state: 'failed', reasonCode: 'codex_write', errorText: '未发送' };
    }
    assert.ok(input.canSubmit!());
    return { state: 'candidate', immediateReplyText: 'done' };
  };
  const id = send('locked');
  await scheduler.drain();
  assert.equal(store.getDelivery(id)?.state, 'failed');
  assert.equal(store.getRoom(roomId)?.budgetRemaining, 5);
  const next = send('next');
  await scheduler.drain();
  assert.equal(store.getDelivery(next)?.state, 'published');
  assert.equal(store.getRoom(roomId)?.budgetRemaining, 4);
  const stamp = store.getDelivery(id)!.updatedAt;
  assert.throws(() => scheduler.retrySubmit(id, 'stale'));
  scheduler.retrySubmit(id, stamp);
  assert.throws(() => scheduler.retrySubmit(id, stamp));
  await scheduler.pollNativeReplies();
  await scheduler.drain();
  assert.equal(store.getDelivery(id)?.state, 'published');
  assert.equal(calls, 3);
  assert.equal(store.getRoom(roomId)?.budgetRemaining, 3);
});

test('retry rejects a submitted failure and preserves the reservation on quota failure', async (t) => {
  const { store, scheduler, adapters, send, roomId } = await setup(t);
  let committed = false;
  adapters.codex.submit = async (input) => {
    if (committed) assert.ok(input.canSubmit!());
    return { state: 'failed', errorText: 'timeout' };
  };
  const id = send('legacy');
  await scheduler.drain();
  const retry = () => scheduler.retrySubmit(id, store.getDelivery(id)!.updatedAt);
  store.db.prepare('UPDATE rooms SET budget_remaining=0 WHERE id=?').run(roomId);
  assert.throws(retry, /补充/);
  store.refundBudget(roomId);
  committed = true;
  retry();
  await scheduler.pollNativeReplies();
  await scheduler.drain();
  assert.equal(store.getDelivery(id)?.nativeRequestId, 'agent-chat-' + id);
  assert.throws(retry);
});
for (const scope of ['room', 'member']) {
  test(
    'pause during a write wait keeps the original thread but defers submission until ' + scope + ' resumes',
    async (t) => {
      const { store, scheduler, adapters, send, member, roomId } = await setup(t);
      const submitted: string[] = [];
      let paused = false;
      adapters.codex.submit = async (input) => {
        if (!paused) {
          paused = true;
          input.onCodexWait!('codex_write');
          if (scope === 'room') scheduler.pauseRoom(roomId);
          else store.updateMember(roomId, member().memberId, { paused: true });
          assert.equal(input.canSubmit!(), false);
          return { state: 'queued_not_woken', deferred: true };
        }
        assert.ok(input.canSubmit!());
        submitted.push(input.binding.nativeSessionId);
        return { state: 'candidate', immediateReplyText: 'done' };
      };
      const id = send('write');
      await scheduler.drain();
      scheduler.reconcileOnStartup();
      assert.equal(store.getDelivery(id)?.attemptCount, 0);
      assert.equal(store.getDelivery(id)?.state, 'queued_not_woken');
      assert.equal(store.getBinding(member().bindingId!)?.nativeSessionId, 'source-thread');
      assert.deepEqual(submitted, []);
      if (scope === 'room') scheduler.resumeRoom(roomId);
      else store.updateMember(roomId, member().memberId, { paused: false });
      await scheduler.pollNativeReplies();
      await scheduler.drain();
      assert.deepEqual(submitted, ['source-thread']);
      assert.equal(store.getDelivery(id)?.state, 'published');
      assert.equal(store.getDelivery(id)?.attemptCount, 1);
      assert.equal(store.getRoom(roomId)?.budgetRemaining, 4);
    },
  );
}

for (const interruption of ['no worker', 'dead during preflight', 'dead after submission']) {
  test('restart on the original Codex thread with ' + interruption, async (t) => {
    const { db, store, scheduler, adapters, roomId, member, send } = await setup(t);
    const submitted = interruption === 'dead after submission';
    adapters.codex.submit = async (input) => {
      if (!submitted) input.onCodexWait!('codex_write');
      if (submitted) assert.ok(input.canSubmit!());
      // Simulate a lost worker before or after committing the original request.
      return { state: 'submitting' };
    };
    const id = send('once');
    await scheduler.drain();
    scheduler.detach();
    const d = store.getDelivery(id)!;
    assert.equal(d.state, 'submitting');
    assert.equal(d.nativeRequestId, (submitted ? 'agent-chat-' : 'preflight-') + id);
    assert.equal(store.getBinding(d.bindingId)?.nativeSessionId, 'source-thread');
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
    assert.deepEqual(writes, submitted ? [] : ['source-thread']);
    assert.deepEqual(reads, submitted ? ['source-thread'] : []);
    assert.equal(store.getDelivery(id)?.state, 'published');
    assert.equal(store.getDelivery(id)?.attemptCount, 1);
    assert.equal(store.listMessages(roomId).filter((m) => m.sourceDeliveryId === id).length, 1);
    assert.equal(store.getRoom(roomId)?.budgetRemaining, 4);
    assert.equal(db.prepare('SELECT 1 FROM session_leases WHERE holder_id=?').get(id), undefined);
  });
}

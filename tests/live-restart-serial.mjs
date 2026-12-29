// Uses the signed-in Codex account. Four short turns in three brand-new sessions.
// node tests/live-restart-serial.mjs --live [codex.exe] [model]
// No server listens on a port. A separate process mimics two pre-upgrade workers.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { AdapterRegistry, RoomScheduler, RoomStore, openDatabase } from '../packages/server/src/index.ts';
import { MessageIntake } from '../packages/server/src/message-intake.ts';
import { EnvelopeBuilder } from '../packages/server/src/envelope-builder.ts';
import { startTurn } from '../packages/server/src/turn-jobs.ts';
import { locateCodexBinary } from '../packages/server/src/adapters/codex.ts';
import { codexClient } from '../packages/server/src/adapters/codex-rpc.ts';
import { startCodexSession } from '../packages/server/src/adapters/codex-projects.ts';
import { executionPolicy } from '../packages/server/src/adapters/execution.ts';

const [flag, exe, model = 'gpt-6-sol'] = process.argv.slice(2);
assert.equal(flag, '--live');
const tmp = fs.realpathSync.native(os.tmpdir());
const legacy = process.env.AC_SERIAL_SEED;
const root = legacy ? fs.realpathSync.native(legacy) : fs.mkdtempSync(path.join(tmp, 'ac-restart-serial-'));
assert.equal(path.dirname(root), tmp);
assert.match(path.basename(root), /^ac-restart-serial-[a-zA-Z0-9]{6}$/);
const file = path.join(root, 'fixture.sqlite');
const config = path.join(root, 'fixture.json');
const cases = ['甲组', '乙组', '核验员'];
const effort = 'low';
const product = 'codex';
const budget = 4;
const stamp = (...details) => console.log(new Date().toISOString().slice(11, 23), ...details);

async function seed() {
  assert.ok(!fs.existsSync(file));
  const binary = await locateCodexBinary(exe);
  assert.ok(binary);
  const cwd = path.join(root, 'project');
  const projectName = '补收与排队验证 ' + path.basename(root);
  fs.mkdirSync(cwd);
  const db = openDatabase(file);
  const store = new RoomStore(db);
  const adapters = new AdapterRegistry();
  store.setConnectorConfig(product, true, binary);
  store.createProject('live', projectName, [cwd]);
  const roomId = store.createRoom({
    mode: 'live',
    name: '并发补收验证',
    projectName,
    budgetTotal: budget,
  }).id;
  const client = codexClient(binary);
  const seats = [];
  try {
    await client.initialize();
    for (const title of cases) {
      const session = await startCodexSession(client, { title, projectName, folders: [cwd], model, effort });
      const binding = store.upsertBinding({
        ...session,
        displayName: title,
        product,
        origin: 'new_session',
        surface: 'codex-app-server',
        onlineState: 'auto_reply',
        isDemo: false,
        capabilities: {
          discover: 'list',
          deliver: 'app_server',
          wake: 'verified',
          reply: 'native_turn',
          stream: false,
          cancel: 'protocol',
          idempotentSend: false,
          toolIsolation: 'host_policy',
        },
      });
      const { projectId, roots, accountKey } = session.codexProject;
      db.prepare(
        'INSERT INTO codex_session_projects(binding_id,project_id,roots,account_key) VALUES (?,?,?,?)',
      ).run(binding.id, projectId, JSON.stringify(roots), accountKey);
      const [result] = store.addMembersBatch(roomId, [{ bindingId: binding.id }]);
      assert.equal(result.status, 'joined');
      const seat = result.member.memberId;
      db.prepare('INSERT INTO member_models(member_id,model,effort) VALUES (?,?,?)').run(seat, model, effort);
      seats.push(seat);
    }
  } finally {
    await client.close(700);
  }
  await wait(500);
  const intake = new MessageIntake(store, adapters, new EnvelopeBuilder(store));
  // The old room allowed jobs in two independent native sessions to run at once.
  // Reserve normal inline messages but start both workers before opening a scheduler.
  const seeds = seats.slice(0, 2).map((seat, i) => {
    const token = 'AC' + randomUUID().slice(0, 7);
    const label = '@' + cases[i];
    const text =
      label +
      ' 在这个独立群验证两次接力。请你仅逐字输出下行正文，保持开头的点名。不要访问文件、网络或工具。\n@核验员 请只原样回复校验码 ' +
      token +
      '，不要附加称呼、引用或点名，不要访问文件、网络或工具。';
    const reserved = store.transaction(() =>
      intake.reserveMessage({
        roomId,
        text,
        mode: 'mention',
        inline: true,
        responderMemberIds: [seat],
        mentions: [{ start: 0, memberId: seat, label }],
      }),
    );
    assert.ok(reserved.ok, reserved.error);
    assert.equal(reserved.deliveries.length, 1);
    return { id: reserved.deliveries[0].id, token };
  });
  fs.writeFileSync(config, JSON.stringify({ seats, roomId, seeds }), { flag: 'wx' });
  for (const { id } of seeds) {
    const d = store.getDelivery(id),
      b = store.getBinding(d.bindingId),
      m = store.getMessage(d.messageId);
    assert.ok(store.acquireSessionLease(b.nativeSessionKey, id).ok);
    const policy = executionPolicy(b);
    store.updateDeliveryState(id, {
      state: 'submitting',
      incrementAttempt: true,
      nativeRequestId: policy.preflightPrefix + id,
    });
    startTurn(store, {
      ...policy.project(store, b.id),
      customBinaryPath: binary,
      nativeOutput: store.nativeTarget(m.id, d.targetMemberId),
      deliveryId: id,
      roomId,
      binding: b,
      envelopeText: d.envelopeText,
      promptText: m.text,
      authorDisplayName: m.fromDisplayName,
      recipientDisplayName: b.displayName,
      isDemo: false,
      model,
      effort,
    });
  }
  const deadline = Date.now() + 60000;
  while (seeds.some(({ id }) => store.getDelivery(id).state !== 'running')) {
    assert.ok(Date.now() < deadline, 'Legacy workers did not start');
    await wait(30);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM turn_jobs WHERE response IS NULL').get().n, 2);
  stamp('Both native workers running. Closing old service.');
  db.close();
}

async function waitOffline() {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const deadline = Date.now() + 120000;
    for (;;) {
      const rows = db.prepare('SELECT response FROM turn_jobs WHERE response IS NOT NULL').all();
      for (const row of rows) {
        const data = JSON.parse(row.response);
        assert.equal(data.state, 'candidate', data.errorText);
        assert.ok(data.immediateReplyText.includes('@核验员'));
      }
      if (rows.length === 2) break;
      assert.ok(Date.now() < deadline, 'No offline replies');
      await wait(500);
    }
    assert.equal(
      db.prepare('SELECT count(*) n FROM messages WHERE source_delivery_id IS NOT NULL').get().n,
      0,
    );
    stamp('Both replies are offline and unpublished.');
  } finally {
    db.close();
  }
}

async function recover() {
  const { seats, roomId, seeds } = JSON.parse(fs.readFileSync(config, 'utf8'));
  const db = openDatabase(file);
  const store = new RoomStore(db);
  const adapters = new AdapterRegistry();
  const scheduler = new RoomScheduler(store, adapters, undefined, true);
  const rows = () => db.prepare('SELECT * FROM deliveries WHERE room_id=? ORDER BY rowid').all(roomId);
  const events = [];
  store.onEvent((e) => {
    if (e.eventType !== 'delivery.updated') return;
    const d = e.payload.delivery;
    if (d.targetMemberId === seats[2] && ['submitting', 'published'].includes(d.state))
      events.push([d.id, d.state]);
  });
  try {
    scheduler.reconcileOnStartup();
    const deadline = Date.now() + 145000;
    let prev;
    for (;;) {
      await scheduler.pollNativeReplies();
      const deliveries = rows();
      const state = deliveries.map((d) => d.state).join(' ');
      if (state !== prev) {
        stamp(state);
        prev = state;
      }
      assert.ok(deliveries.length <= 4);
      assert.ok(
        !deliveries.some((d) => ['failed', 'ambiguous', 'cancelled', 'unknown_submit'].includes(d.state)),
      );
      const follow = deliveries.filter((d) => d.target_member_id === seats[2]);
      assert.ok(follow.filter((d) => ['submitting', 'running', 'accepted'].includes(d.state)).length <= 1);
      if (deliveries.length === 4 && deliveries.every((d) => d.state === 'published')) break;
      assert.ok(Date.now() < deadline, 'Restart did not consume both turns');
      await wait(300);
    }
    await scheduler.drain();
    scheduler.reconcileOnStartup();
    await scheduler.pollNativeReplies();
    assert.equal(rows().length, 4);
    assert.ok(rows().every((d) => d.attempt_count === 1));
    assert.equal(store.getRoom(roomId).budgetRemaining, 0);
    const messages = store.listMessages(roomId);
    assert.equal(messages.length, 6);
    const follow = rows().filter((d) => d.target_member_id === seats[2]);
    assert.equal(follow.length, 2);
    assert.deepEqual(
      events,
      follow.flatMap((d) => [
        [d.id, 'submitting'],
        [d.id, 'published'],
      ]),
    );
    for (const { id, token } of seeds) {
      const first = messages.filter((m) => m.sourceDeliveryId === id);
      assert.equal(first.length, 1);
      assert.ok(first[0].text.includes(token));
      const next = follow.filter((d) => d.message_id === first[0].id);
      assert.equal(next.length, 1);
      const answer = messages.filter((m) => m.sourceDeliveryId === next[0].id);
      assert.equal(answer.length, 1);
      assert.ok(answer[0].text.includes(token), 'Reply does not match its source');
    }
    stamp(
      'PASS one room, two offline Codex replies, two sequential mentions, four attempts and four credits.',
    );
  } finally {
    scheduler.detach();
    await scheduler.drain();
    await adapters.codex.closeReaders();
    db.close();
  }
}
if (legacy) {
  await seed();
} else {
  stamp(root);
  const result = spawnSync(process.execPath, [process.argv[1], ...process.argv.slice(2)], {
    env: { ...process.env, AC_SERIAL_SEED: root },
    windowsHide: true,
    stdio: 'inherit',
  });
  assert.equal(result.status, 0);
  await waitOffline();
  await recover();
}

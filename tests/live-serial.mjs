// Opt-in account verification. New native sessions, isolated DB and workspace.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RoomStore, RoomScheduler, AdapterRegistry, openDatabase } from '../packages/server/src/index.ts';
import { inviteNewSession } from '../packages/server/src/session-invites.ts';
import { locateCodexBinary } from '../packages/server/src/adapters/codex.ts';
import { setProjectSerialization } from '../packages/server/src/project-serialization.ts';
assert.equal(process.argv[2], '--live');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-serial-'));
const folder = path.join(root, 'project');
fs.mkdirSync(folder);
const store = new RoomStore(openDatabase(path.join(root, 'test.sqlite'))),
  adapters = new AdapterRegistry();
store.setConnectorConfig('codex', true, await locateCodexBinary());
const scheduler = new RoomScheduler(store, adapters, undefined, true);
const projectName = '串行验收 ' + randomUUID().slice(0, 5);
store.createProject('live', projectName, [folder]);
const room = () =>
  store.createRoom({ mode: 'live', name: randomUUID().slice(0, 6), projectName, budgetTotal: 40 }).id;
const group = room(),
  other = room(),
  ids = {},
  names = {};
const code = () => randomUUID().slice(0, 6);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const trace = [],
  violations = [];
let parallel = false;
store.onEvent(({ eventType, payload }) => {
  if (eventType !== 'delivery.updated') return;
  const d = payload.delivery;
  if (d.state !== 'submitting' || d.reasonCode === 'supplementing') return;
  const active = store.db
    .prepare(
      `SELECT d.id FROM deliveries d WHERE d.state IN ('running','accepted','submitting','unknown_submit') AND NOT EXISTS(SELECT 1 FROM delivery_supplements s WHERE s.delivery_id=d.id)`,
    )
    .all();
  if (active.length > 1 && !parallel) violations.push(active);
  const name = names[d.targetMemberId];
  trace.push({ name, id: d.id });
  log('start', name);
});
async function invite(name, r = group) {
  const { member } = await inviteNewSession(store, adapters, r, {
    product: 'codex',
    projectName,
    folders: [folder],
    title: name,
    model: 'gpt-6-sol',
    effort: 'low',
    requestId: randomUUID(),
    ...store.workspaceIndex('live').projectVersions[projectName],
  });
  ids[name] = member.memberId;
  names[member.memberId] = name;
  log('new', member.displayName, member.toolScope);
}
function send(to, body, deliveryMode = 'queue', roomId = group) {
  const result = scheduler.sendMessage({
    roomId,
    mode: 'mention',
    inline: true,
    text: [...to].map((n) => '@' + n).join(' ') + ' 独立回归检查。无需工具。' + body,
    responderMemberIds: [...to].map((n) => ids[n]),
    deliveryMode,
  });
  assert.ok(result.ok, result.error);
  return result.deliveries[0].id;
}
const once = () => '只回复文本 OK-' + code() + '，不要点名。';
const relay = (to) =>
  '请向以下成员转交检查。按顺序在回复开头用半角艾特符号分别点名 ' +
  [...to].join(' 和 ') +
  '，以空格分隔，随后写「各自只回复 DONE-' +
  code() +
  '，不要点名。」不要其他内容。';
async function until(check) {
  const deadline = Date.now() + 130000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'timeout');
    await wait(120);
    await scheduler.pollNativeReplies();
  }
}
const done = () =>
  !store.db.prepare("select 1 from deliveries where state not in ('cancelled','published','failed')").get();
async function test(n, expected, run) {
  if (process.argv.length > 3 && !process.argv.slice(3).includes(String(n))) return;
  log('case', n);
  trace.length = 0;
  const before = store.getLatestSeq(group);
  await run();
  await until(done);
  await scheduler.drain();
  const replies = store.listMessages(group).filter((m) => m.seq > before && m.sourceDeliveryId);
  log(
    n,
    trace.map((t) => t.name).join(''),
    replies.map((m) => m.text.slice(0, 62)),
  );
  assert.deepEqual(violations, []);
  assert.equal(trace.map((t) => t.name).join(''), expected);
  for (const t of trace) {
    const d = store.getDelivery(t.id);
    assert.ok(
      d.state === 'published' || d.reasonCode === 'passed' || (n === 10 && d.reasonCode === 'owner_closed'),
      d.errorText ?? d.state,
    );
  }
  log('PASS', n);
}
try {
  log(root);
  for (const name of process.argv[3] === '13' ? 'AB' : 'ABC') await invite(name);
  await test(1, 'AB', async () => {
    const id = send('A', once());
    const second = send('B', once());
    assert.equal(store.getDelivery(second).attemptCount, 0);
    await until(done);
    const reply = store.listMessages(group).find((m) => m.sourceDeliveryId === id);
    assert.ok(store.getDelivery(second).envelopeText.includes(reply.text));
  });
  await test(2, 'ABB', async () => {
    const id = send('AB', once());
    await until(() => store.getDelivery(id).state === 'running');
    const late = send('B', once());
    assert.equal(store.getDelivery(late).attemptCount, 0);
    await until(done);
    assert.equal(trace.at(-1).id, late);
  });
  await test(3, 'ABC', async () => send('A', relay('BC')));
  await test(4, 'ABC', async () => send('AB', 'A 执行此要求，B 只回复收到即可。' + relay('C')));
  await test(5, 'ABCA', async () =>
    send('ABC', 'A 和 C 不要点名，各自只回复本人名字加 OK。只有 B 执行此要求。' + relay('A')),
  );
  await test(6, 'ACB', async () => {
    const id = send('A', once());
    await until(() => store.getDelivery(id).state === 'running');
    send('C', once());
    const extra = send('AB', 'A 请在当前回复中另加 EXTRA，B 只回复 BOK，都不要点名。', 'steer');
    await until(done);
    assert.equal(store.getDelivery(extra).reasonCode, 'supplemented');
    assert.ok(store.listMessages(group).some((m) => m.sourceDeliveryId === id && m.text.includes('EXTRA')));
  });
  await test(7, 'ADAD', async () => {
    await invite('D', other);
    parallel = true;
    const a = send('A', once()),
      d = send('D', once(), 'queue', other);
    assert.ok(store.getDelivery(a).attemptCount && store.getDelivery(d).attemptCount);
    await until(done);
    parallel = false;
    setProjectSerialization(store, group, true);
    send('A', once());
    const queued = store.getDelivery(send('D', once(), 'queue', other));
    assert.equal(queued.attemptCount, 0);
    const item = store.deliveryMap(other, [queued.messageId]).get(queued.messageId)[0];
    assert.equal(item.blockedByRoomId, group);
    assert.ok(item.blockedBy.includes(store.getRoom(group).name));
    log('blocked', item.blockedBy);
    await until(done);
    setProjectSerialization(store, group, false);
  });
  for (const n of [8, 9])
    await test(n, 'CABC', async () => {
      store.updateMember(group, ids.C, { isManager: true, toolScope: 'collaborate' });
      const order =
        n === 8
          ? '两人分别只回复各自名字和 READY，均不点名。'
          : 'A 务必在开头用半角艾特点名 C 并请其只回复 FINISH，B 只回复 B-READY 不点名。';
      send(
        'C',
        '你是管理员，请在开头用半角艾特依次点名 A 和 B 进行派单，空格分隔，后面照抄下列要求。' +
          order +
          ' 收齐后你只需回复 FINISH 不再点名。',
      );
      await until(done);
      store.updateMember(group, ids.C, { isManager: false });
    });
  await test(13, 'AB', async () => {
    const first = send(
      'AB',
      '本次用于明确跳过的群聊验收。A 请只回复 A-DONE。B 请选择本轮不发言，严格只输出 <ac-pass/> 。',
    );
    const source = store.getMessage(store.getDelivery(first).messageId);
    assert.equal(source.reservations[0].memberId, ids.B);
    assert.equal(source.reservations[0].status, 'reserved');
    await until(done);
    const after = store.getMessage(source.id);
    assert.equal(after.deliveries[1].reasonCode, 'passed');
    assert.equal(
      store.listMessages(group).filter((m) => m.sourceDeliveryId === after.deliveries[1].id).length,
      0,
    );
  });
  await test(10, 'AB', async () => {
    const first = send('A', once());
    await until(() => store.getDelivery(first).state === 'running');
    scheduler.review(group, first, false);
    const second = send('B', once());
    assert.equal(store.getDelivery(second).attemptCount, 0);
    await until(done);
    assert.equal(store.listMessages(group).filter((m) => m.sourceDeliveryId === first).length, 0);
    assert.equal(store.getDelivery(first).reasonCode, 'owner_closed');
  });
  await test(12, 'AB', async () => {
    store.updateRoom(group, { budgetRemaining: 2 });
    send('A', relay('BC'));
    await until(done);
    assert.equal(store.getRoom(group).budgetRemaining, 0);
    const skipped = store
      .listMessages(group)
      .findLast((m) => m.reservations?.some((s) => s.status === 'budget_exhausted'));
    assert.equal(skipped?.reservations[0].memberId, ids.C);
  });
} finally {
  scheduler.detach();
  await scheduler.drain();
  store.db.close();
}

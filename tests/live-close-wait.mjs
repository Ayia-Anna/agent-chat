// node tests/live-close-wait.mjs --live kimi-code|deepseek-harness|opencode <absolute CLI path>
// Three real prompts in two new rooms. No previously existing session is used.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { openLiveRoom } from './live-room-fixture.mjs';

const { product, api, store, scheduler, log, createRoom, invite, send, token, close } = await openLiveRoom([
  'kimi-code',
  'deepseek-harness',
  'opencode',
]);
const oc = product === 'opencode';
const db = store.db;
const job = db.prepare('SELECT 1 FROM turn_jobs WHERE delivery_id=? AND response IS NULL');
const submitted = new Map();
store.onEvent(({ eventType, payload }) => {
  if (eventType === 'delivery.updated' && payload.delivery.state === 'submitting') {
    const id = payload.delivery.id;
    if (!submitted.has(id)) submitted.set(id, Date.now());
  }
});

// OpenCode owns its own worker. Compare its idle event against the start
// of the next dispatch, not just the time OpenCode picked it off its queue.
async function nativeTurns(member, ids) {
  const session = store.getBinding(member.bindingId).nativeSessionId;
  const endpoint = new URL(
    '/api/session/' + encodeURIComponent(session) + '/message?order=desc&limit=100',
    process.env.AC_TEST_ENDPOINT,
  );
  const r = await fetch(endpoint, {
    headers: { Authorization: process.env.AC_TEST_AUTH },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(r.ok);
  const entries = (await r.json()).data.reverse();
  assert.deepEqual(
    entries.filter((m) => m.type === 'user').map((m) => m.id),
    ids.map((id) => 'msg_' + id),
  );
  const idle = entries.filter((m) => m.type === 'idle');
  assert.ok(
    idle.length === ids.length &&
      idle.every((m) => m.outcome === 'succeeded' && Number.isFinite(m.time.created)),
  );
  return idle.map((m) => m.time.created);
}
async function until(id, state) {
  const end = Date.now() + 120000;
  let prev;
  do {
    await scheduler.pollNativeReplies();
    const d = store.getDelivery(id);
    if (d.state !== prev) log((prev = d.state), d.reasonCode || '');
    if (state === d.state) return d;
    assert.ok(
      !['failed', 'cancelled', 'ambiguous', 'unknown_submit', 'published'].includes(d.state),
      'unexpected status',
    );
    await wait(75);
  } while (Date.now() < end);
  assert.fail('waiting for ' + state);
}
function checkQueued(id, holder) {
  const queued = store.getDelivery(id);
  assert.equal(queued.state, 'queued_not_woken');
  assert.equal(queued.attemptCount, 0);
  const block = store
    .deliveryMap(queued.roomId, [queued.messageId])
    .get(queued.messageId)
    .find((d) => d.id === id);
  assert.equal(block.blockedByRoomId, store.getDelivery(holder).roomId);
  log('blocked', block.blockedBy);
  if (!oc) assert.ok(job.get(holder));
  assert.ok(!job.get(id));
  assert.ok(!submitted.has(id));
}
const prompt = (code) => '本轮是独立测试。不要读写文件或调用工具。只回复 ' + code + '-' + token + '。';
let error;
try {
  const original = createRoom('Main'),
    other = createRoom('Other');
  const a = await invite(original, 'First'),
    b = await invite(original, 'Second');
  assert.notEqual(a.nativeSessionKey, b.nativeSessionKey);
  const [{ member: c }] = store.addMembersBatch(other, [{ bindingId: b.bindingId }]);
  assert.ok(c && c.bindingId === b.bindingId);
  // Capture exact worker boundaries, even if two changes fall in one poll.
  if (!oc)
    db.exec(`CREATE TABLE worker_timeline(id TEXT,event TEXT,done INTEGER);
    CREATE TRIGGER observe_start AFTER INSERT ON turn_jobs BEGIN
      INSERT INTO worker_timeline VALUES(NEW.delivery_id,'start',0);
    END;
    CREATE TRIGGER observe_finish AFTER UPDATE OF response ON turn_jobs WHEN OLD.response IS NULL AND NEW.response IS NOT NULL BEGIN
      INSERT INTO worker_timeline VALUES(NEW.delivery_id,'finish',NEW.cancel_requested_at IS NULL AND json_extract(NEW.response,'$.state')='candidate');
    END;`);
  const first = send(a, prompt('ONE'));
  const { state, updatedAt, review } = await until(first, 'running');
  assert.equal(review, 'waiting');
  const r = await api('rooms/' + original + '/deliveries/' + first + '/review', {
    action: 'close',
    state,
    updatedAt,
  });
  assert.ok(r.ok);
  const closedAt = Date.now();
  assert.equal(store.getDelivery(first).reasonCode, 'owner_closed');
  if (oc) assert.ok(db.prepare('SELECT 1 FROM closed_turns WHERE delivery_id=?').get(first));
  const second = send(b, prompt('TWO'));
  checkQueued(second, first);
  log('same room queued after closing a running delivery');
  await until(second, 'running');
  const third = send(c, prompt('THREE'));
  checkQueued(third, second);
  log('same native session queued across rooms');
  await until(second, 'published');
  await until(third, 'published');
  const ids = [first, second, third];
  if (oc) {
    assert.ok(!db.prepare('SELECT 1 FROM closed_turns WHERE delivery_id=?').get(first));
    const [end1] = await nativeTurns(a, [first]);
    const [end2, end3] = await nativeTurns(b, [second, third]);
    const timeline = [
      submitted.get(first),
      closedAt,
      end1,
      submitted.get(second),
      end2,
      submitted.get(third),
      end3,
    ];
    assert.ok(timeline.every((t) => Number.isFinite(t)));
    log(
      'submit, close, idle, submit, idle, submit, idle (ms)',
      timeline.map((t) => t - timeline[0]),
    );
    assert.ok(end1 > closedAt);
    assert.deepEqual(
      timeline,
      [...timeline].sort((x, y) => x - y),
    );
  } else {
    const timeline = db
      .prepare('SELECT * FROM worker_timeline ORDER BY rowid')
      .all()
      .map((x) => [ids.indexOf(x.id), x.event, x.done]);
    log('worker timeline', timeline);
    assert.deepEqual(
      timeline,
      ids.flatMap((_, i) => [
        [i, 'start', 0],
        [i, 'finish', 1],
      ]),
    );
  }
  assert.equal(store.getDelivery(first).review, 'closed');
  for (const [room, id, word] of [
    [original, second, 'TWO'],
    [other, third, 'THREE'],
  ]) {
    const replies = store.listMessages(room).filter((m) => m.sourceDeliveryId);
    assert.ok(
      replies.length === 1 &&
        replies[0].sourceDeliveryId === id &&
        replies[0].text.includes(word + '-' + token),
    );
    // The closed prompt had already reached its CLI and still costs one turn.
    assert.equal(store.getRoom(room).budgetRemaining, room === original ? 4 : 5);
  }
  log('PASS');
} catch (e) {
  error = e;
} finally {
  await close(error);
}

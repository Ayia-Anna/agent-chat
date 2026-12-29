import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { initialRefresh, parseChange, refreshViews } from '../apps/web/src/event-refresh.ts';
import {
  AdapterRegistry,
  AgentChatMcpHandler,
  createHttpServer,
  openDatabase,
  RoomScheduler,
  RoomStore,
} from '../packages/server/src/index.ts';

async function start(t: TestContext) {
  const store = new RoomStore(openDatabase(':memory:'));
  const adapters = new AdapterRegistry();
  const scheduler = new RoomScheduler(store, adapters);
  const mcp = new AgentChatMcpHandler(store, scheduler);
  const app = createHttpServer(store, scheduler, adapters, mcp, { port: 0 });
  const { url } = await app.listen();
  t.after(async () => {
    await app.close();
    store.db.close();
  });
  return { store, url, headers: { Authorization: 'Bearer ' + app.bearerToken } };
}

test('bootstrap and preflight only trust the same host and port by default', async (t) => {
  const { url } = await start(t);
  for (const origin of [
    'http://localhost:5173',
    'http://127.0.0.1:4173',
    'null',
    url.replace('127.0.0.1', 'localhost'),
  ]) {
    for (const method of ['GET', 'OPTIONS']) {
      const res = await fetch(url + '/v1/bootstrap', { method, headers: { origin } });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('access-control-allow-origin'), null);
      assert.ok(!('token' in ((await res.json()) as object)));
    }
  }
  const same = await fetch(url + '/v1/bootstrap', { headers: { origin: url } });
  assert.equal(same.status, 200);
  assert.equal(same.headers.get('access-control-allow-origin'), url);
  assert.equal((await fetch(url + '/v1/bootstrap')).status, 200);
});

test('Vite access is opt-in for one origin and ignored by the desktop host', async (t) => {
  const origin = 'http://127.0.0.1:5173';
  process.env.AGENT_CHAT_DEV_ORIGIN = origin;
  t.after(() => {
    delete process.env.AGENT_CHAT_DEV_ORIGIN;
    delete process.env.AGENT_CHAT_DESKTOP;
  });
  const dev = await start(t);
  assert.equal((await fetch(dev.url + '/v1/bootstrap', { headers: { origin } })).status, 200);
  assert.equal(
    (await fetch(dev.url + '/v1/bootstrap', { headers: { origin: 'http://localhost:5173' } })).status,
    403,
  );
  process.env.AGENT_CHAT_DESKTOP = '1';
  const desktop = await start(t);
  assert.equal((await fetch(desktop.url + '/v1/bootstrap', { headers: { origin } })).status, 403);
});

test('SSE isolates delivery updates to the active timeline and batches related invalidations', () => {
  const event = (eventType: string, roomId: string | null) => ({ roomId, eventType });
  const delivery = event('delivery.updated', 'background');
  const active = event('delivery.updated', 'open');
  assert.deepEqual(refreshViews(initialRefresh, [delivery], 'open', new Set(['background'])), {
    ...initialRefresh,
    timeline: 1,
  });
  assert.deepEqual(parseChange('id: 1\nevent: delivery.updated\ndata: ' + JSON.stringify(active)), active);
  assert.equal(parseChange('data: {oops'), null);
  const refresh = (...events: (typeof active)[]) => refreshViews(initialRefresh, events, 'open');
  assert.equal(refresh(delivery, delivery), initialRefresh);
  assert.deepEqual(refresh(delivery, active, active), { ...initialRefresh, timeline: 1 });
  assert.deepEqual(refresh(event('message.created', 'background'), delivery), {
    ...initialRefresh,
    rooms: 1,
  });
  assert.deepEqual(refresh(event('room.updated', 'open'), active), {
    ...initialRefresh,
    rooms: 1,
    timeline: 1,
    interactions: 1,
  });
  assert.deepEqual(refresh(event('approval.created', 'background'), delivery), {
    ...initialRefresh,
    approvals: 1,
  });
  assert.deepEqual(refresh(event('approval.expired', null)), { ...initialRefresh, approvals: 1 });
  assert.deepEqual(refresh(event('worktree.updated', 'open')), { ...initialRefresh, desk: 1 });
  assert.deepEqual(refresh(event('dispatch.updated', null)), { ...initialRefresh, desk: 1 });
  assert.equal(refresh(event('dispatch.updated', 'background')), initialRefresh);
  const question = event('interaction.updated', 'open');
  assert.deepEqual(refresh(question, question), { ...initialRefresh, rooms: 1, interactions: 1 });
  assert.deepEqual(refresh(event('interaction.updated', 'background')), { ...initialRefresh, rooms: 1 });
  const all = { rooms: 1, timeline: 1, desk: 1, approvals: 1, sessions: 1, interactions: 1 };
  assert.deepEqual(refresh(event('stream.reset', null)), all);
  assert.deepEqual(refreshViews(initialRefresh, null, 'open'), all);
});

test(
  'trimmed SSE cursors get a reset, then receive new events; recent cursors still replay',
  { timeout: 8000 },
  async (t) => {
    const { store, url, headers } = await start(t);
    store.transaction(() => {
      for (let i = 0; i < 2304; i++) store.emitEvent('live', 'turn.started', {});
    });
    const events = store.listEvents(null, 0, 3000);
    assert.equal(events.length, 2000);
    assert.equal(events[0].seq, 305);
    const controller = new AbortController();
    const stream = async (after: number) => {
      const res = await fetch(url + '/v1/rooms/live/events?after=' + after, {
        headers,
        signal: controller.signal,
      });
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      return async () => Buffer.from((await reader.read()).value!).toString();
    };
    try {
      const stale = await stream(1);
      const frame = await stale();
      assert.match(frame, /id: 2304\nevent: stream\.reset/);
      assert.doesNotMatch(frame, /turn\.started/);
      const recent = await stream(2303);
      assert.match(await recent(), /id: 2304\nevent: turn\.started/);
      store.emitEvent('live', 'message.created', {});
      assert.match(await stale(), /id: 2305\nevent: message\.created/);
    } finally {
      controller.abort();
    }
  },
);

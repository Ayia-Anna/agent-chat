import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { RoomRecord } from '@agent-chat/shared';
import {
  AdapterRegistry,
  AgentChatMcpHandler,
  RoomScheduler,
  RoomStore,
  createHttpServer,
  initSchema,
  openDatabase,
} from '../packages/server/src/index.ts';

async function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-chat-budget-'));
  const file = path.join(root, 'test.sqlite');
  async function start() {
    const store = new RoomStore(openDatabase(file));
    const adapters = new AdapterRegistry();
    const scheduler = new RoomScheduler(store, adapters);
    const app = createHttpServer(store, scheduler, adapters, new AgentChatMcpHandler(store, scheduler), {
      port: 0,
    });
    const { url } = await app.listen();
    return {
      store,
      app,
      url,
      async close() {
        await app.close();
        scheduler.detach();
        store.db.close();
      },
    };
  }
  let service = await start();
  t.after(async () => {
    await service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  async function request<T = unknown>(method: string, route: string, body?: object, expected = 200) {
    const res = await fetch(service.url + '/v1/' + route, {
      method,
      headers: { Authorization: 'Bearer ' + service.app.bearerToken, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const data = (await res.json()) as T;
    assert.equal(res.status, expected, method + ' ' + route + ' ' + JSON.stringify(data));
    return data;
  }
  return {
    request,
    async restart() {
      await service.close();
      service = await start();
    },
    async create(name: string, budgetTotal?: number, mode: RoomRecord['mode'] = 'live') {
      const { room } = await request<{ room: RoomRecord }>('POST', 'rooms', { name, mode, budgetTotal }, 201);
      return room.id;
    },
    async defaultBudget() {
      const result = await request<{ preferences: { defaultRoomBudget: number } }>('GET', 'preferences');
      return result.preferences.defaultRoomBudget;
    },
    async check(id: string, remaining: number, total: number, follows: boolean) {
      const { rooms } = await request<{ rooms: RoomRecord[] }>('GET', 'rooms');
      const room = rooms.find((r) => r.id === id);
      assert.ok(room);
      assert.deepEqual(
        [room.budgetRemaining, room.budgetTotal, room.budgetFollowsDefault],
        [remaining, total, follows],
        room.name,
      );
    },
    refund: (id: string, amount: number) => service.store.refundBudget(id, amount),
  };
}

const budget = (id: string) => 'rooms/' + id + '/budget';

test('global limits apply to new and following rooms only, with overrides and balances surviving restart', async (t) => {
  const { request, create, defaultBudget, check, restart } = await fixture(t);
  assert.equal(await defaultBudget(), 20);
  const follow = await create('跟随默认');
  const override = await create('单群设置');
  const explicit = await create('指定与默认相同的上限', 20);
  await check(follow, 20, 20, true);
  await request('PATCH', budget(override), { budgetTotal: 9 });
  await check(override, 9, 9, false);
  await request('PATCH', budget(override), { budgetTotal: 30 });
  await check(override, 9, 30, false);
  await request('PATCH', 'preferences', { defaultRoomBudget: 30 });
  await check(follow, 20, 30, true);
  await check(explicit, 20, 20, false);
  const demo = await create('新演示群', undefined, 'demo');
  await check(demo, 30, 30, true);
  await request('PATCH', 'preferences', { defaultRoomBudget: 12 });
  await restart();
  assert.equal(await defaultBudget(), 12);
  await check(demo, 12, 12, true);
  await check(follow, 12, 12, true);
  await check(override, 9, 30, false);
  await check(explicit, 20, 20, false);
  await check(await create('重启后建群'), 12, 12, true);
  await request('PATCH', budget(override), { budgetTotal: null });
  await check(override, 9, 12, true);
  await request('PATCH', 'preferences', { defaultRoomBudget: 7 });
  await check(override, 7, 7, true);
  await check(explicit, 20, 20, false);
});

test('concurrent refills, repeated top-ups and delayed refunds never inflate the room limit', async (t) => {
  const { request, create, check, refund, restart } = await fixture(t);
  const id = await create('补充测试', 1);
  await request('PATCH', budget(id), { budgetTotal: 60 });
  await Promise.all([3, 5, 9].map((delta) => request('POST', budget(id), { delta })));
  await check(id, 18, 60, false);
  await request('POST', budget(id), { fill: true });
  await request('POST', budget(id), { fill: true });
  await request('POST', budget(id), { delta: 1 });
  await check(id, 60, 60, false);
  await request('PATCH', budget(id), { budgetTotal: 65 });
  await Promise.all([4, 4, 4].map((delta) => request('POST', budget(id), { delta })));
  await check(id, 65, 65, false);
  await request('PATCH', budget(id), { budgetTotal: 70 });
  refund(id, 12);
  await check(id, 70, 70, false);
  await request('PATCH', budget(id), { budgetTotal: 20 });
  refund(id, 1);
  await restart();
  await check(id, 20, 20, false);
});

test('invalid limits and refill amounts leave the global default, room override and balance intact', async (t) => {
  const { request, create, check, defaultBudget } = await fixture(t);
  const id = await create('输入校验', 2);
  await request('PATCH', budget(id), { budgetTotal: 10 });
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '5', true]) {
    await request('PATCH', 'preferences', { defaultRoomBudget: invalid }, 400);
    await request('PATCH', budget(id), { budgetTotal: invalid }, 400);
    await request('POST', budget(id), { delta: invalid }, 400);
  }
  await request('PATCH', 'preferences', { defaultRoomBudget: null }, 400);
  await request('POST', budget(id), { fill: 'true' }, 400);
  await request('PATCH', budget(id), {}, 400);
  await check(id, 2, 10, false);
  assert.equal(await defaultBudget(), 20);
});

test('v7 migration removes cumulative top-ups and preserves smaller caps, remaining quota and paused rooms', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const store = new RoomStore(db);
  for (const [total, remaining] of [
    [85, 29],
    [76, 3],
    [20, 0],
    [7, 5],
  ]) {
    const room = store.createRoom({ name: '旧群' + total, projectName: '', budgetTotal: total });
    store.updateRoom(room.id, { status: 'paused', budgetRemaining: remaining });
  }
  db.exec('ALTER TABLE rooms DROP COLUMN budget_follows_default; PRAGMA user_version=7');
  initSchema(db);
  const snapshot = () =>
    store.listRooms().map((r) => [r.budgetRemaining, r.budgetTotal, r.budgetFollowsDefault, r.status]);
  assert.deepEqual(snapshot(), [
    [20, 20, true, 'paused'],
    [3, 20, true, 'paused'],
    [0, 20, true, 'paused'],
    [5, 7, false, 'paused'],
  ]);
  store.setPreference('defaultRoomBudget', 31);
  initSchema(db);
  assert.deepEqual(snapshot(), [
    [20, 31, true, 'paused'],
    [3, 31, true, 'paused'],
    [0, 31, true, 'paused'],
    [5, 7, false, 'paused'],
  ]);
});

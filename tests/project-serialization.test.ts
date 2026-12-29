import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AdapterRegistry,
  AgentChatMcpHandler,
  createHttpServer,
  initSchema,
  openDatabase,
  RoomScheduler,
  RoomStore,
} from '../packages/server/src/index.ts';
import { folderSetKey } from '../packages/server/src/project-folders.ts';
import {
  projectSerialKey,
  projectSerialization,
  setProjectSerialization,
} from '../packages/server/src/project-serialization.ts';
import { projectVersion } from '../packages/server/src/store/rooms.ts';

const roots = [path.resolve('apps'), path.resolve('packages')];

test('v6 upgrade adds prompt storage, target lookup and opt-in project settings without changing rooms', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'chat-project-queue-'));
  const file = path.join(root, 'chat.db');
  let db = openDatabase(file);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const store = new RoomStore(db);
  store.createProject('live', 'A', roots);
  const room = store.createRoom({ name: '讨论', projectName: 'A' }).id;
  db.exec(`
    DROP TABLE serialized_projects;
    DROP TABLE delivery_prompts;
    DROP INDEX delivery_round_target;
    PRAGMA user_version=6;
  `);
  initSchema(db);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 8);
  assert.equal(db.prepare('PRAGMA foreign_key_list(delivery_prompts)').get()?.on_delete, 'CASCADE');
  assert.deepEqual(
    db
      .prepare('PRAGMA index_info(delivery_round_target)')
      .all()
      .map((row) => row.name),
    ['round_id', 'target_member_id'],
  );
  assert.equal(projectSerialization(store, room)?.enabled, false);
  assert.equal(projectSerialKey(store, room), null);
  setProjectSerialization(store, room, true);
  const key = folderSetKey(store.getProjectFolders('live', 'A'));
  db.close();
  db = openDatabase(file);
  assert.equal(projectSerialKey(new RoomStore(db), room), key);
});

test('serialization follows the complete live source set across aliases, folder edits and room moves', (t) => {
  const store = new RoomStore(openDatabase(':memory:'));
  t.after(() => store.db.close());
  store.createProject('live', 'A', roots);
  store.createProject('live', 'B', [...roots].reverse());
  store.createProject('live', 'C', roots.slice(0, 1));
  const room = (name: string, projectName: string) => store.createRoom({ name, projectName }).id;
  const a = room('设计', 'A');
  const b = room('实现', 'B');
  const c = room('其他', 'C');
  setProjectSerialization(store, a, true);
  const key = projectSerialKey(store, a);
  assert.ok(key);
  assert.equal(projectSerialKey(store, room('新群', 'A')), key);
  assert.equal(projectSerialKey(store, b), key);
  assert.equal(projectSerialKey(store, c), null);
  store.editRoom(c, 'live', { projectName: 'B' });
  assert.equal(projectSerialKey(store, c), key);
  store.editProject('live', 'A', { newName: '改名' });
  assert.equal(projectSerialKey(store, a), key);
  store.editProject('live', '改名', { ...projectVersion(store, 'live', '改名'), folders: [roots[1]] });
  assert.equal(projectSerialKey(store, a), null);
  assert.equal(projectSerialKey(store, b), key);
  store.deleteProject('live', 'B');
  assert.equal(projectSerialKey(store, b), null);
  assert.equal(store.db.prepare('SELECT 1 FROM serialized_projects').get(), undefined);
  store.createProject('live', 'B', roots);
  assert.equal(projectSerialKey(store, room('重建', 'B')), null);
});

test('dispatch settings share a switch, reject stale updates and omit default/demo projects', async (t) => {
  const store = new RoomStore(openDatabase(':memory:'));
  const adapters = new AdapterRegistry();
  const scheduler = new RoomScheduler(store, adapters);
  const app = createHttpServer(store, scheduler, adapters, new AgentChatMcpHandler(store, scheduler), {
    port: 0,
  });
  const { url } = await app.listen();
  t.after(async () => {
    await app.close();
    scheduler.detach();
    store.db.close();
  });
  store.createProject('demo', '演示', roots);
  store.createProject('live', 'A', roots);
  store.createProject('live', 'B', [...roots].reverse());
  const a = store.createRoom({ name: '一', projectName: 'A' }).id;
  const b = store.createRoom({ name: '二', projectName: 'B' }).id;
  const demo = store.createRoom({ mode: 'demo', name: '示例', projectName: '演示' }).id;
  const fallback = store.createRoom({ name: '默认', projectName: '' }).id;
  async function request(id: string, patch?: unknown, expected = 200) {
    const response = await fetch(url + '/v1/rooms/' + id + '/dispatch', {
      headers: { Authorization: 'Bearer ' + app.bearerToken },
      method: patch === undefined ? 'GET' : 'PATCH',
      body: patch === undefined ? undefined : JSON.stringify({ projectSerialization: patch }),
    });
    const data = (await response.json()) as {
      projectSerialization?: ReturnType<typeof projectSerialization>;
    };
    assert.equal(response.status, expected, JSON.stringify(data));
    return data.projectSerialization;
  }
  const first = await request(a);
  assert.equal(first?.enabled, false);
  const enabled = { ...first, enabled: true };
  await request(a, null, 400);
  await request(a, { ...first, enabled: 'false' }, 400);
  await request(a, { enabled: true }, 400);
  assert.deepEqual(await request(a, enabled), enabled);
  const second = await request(b);
  assert.equal(second?.enabled, true);
  for (const room of [demo, fallback]) {
    assert.equal(await request(room), undefined);
    await request(room, enabled, 400);
    assert.equal(projectSerialKey(store, room), null);
  }
  await request(b, { ...second, enabled: false });
  assert.equal((await request(a))?.enabled, false);
  store.editRoom(b, 'live', { projectName: 'A' });
  await request(b, { ...second, enabled: true }, 400);
  store.editProject('live', 'A', { ...projectVersion(store, 'live', 'A'), folders: [roots[0]] });
  await request(a, enabled, 400);
  assert.equal(projectSerialKey(store, a), null);
});

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { cleanup } from '../packages/server/src/cleanup.ts';
import {
  AdapterRegistry,
  initSchema,
  openDatabase,
  RoomScheduler,
  RoomStore,
  seedDemoWorkspace,
} from '../packages/server/src/index.ts';

async function v4Fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agent-chat-migrate-')));
  const file = path.join(root, 'test.sqlite');
  const db = openDatabase(file);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const store = new RoomStore(db);
  seedDemoWorkspace(store);
  const scheduler = new RoomScheduler(store, new AdapterRegistry());
  const roomId = 'room_demo_arch';
  const member = store.listMembers(roomId).find((m) => m.bindingId)!;
  const sent = scheduler.sendMessage({
    roomId,
    mode: 'mention',
    responderMemberIds: [member.memberId],
    text: 'test',
  });
  assert.ok(sent.ok, sent.error);
  await scheduler.drain();
  const id = sent.deliveries![0].id;
  const reply = store.listMessages(roomId).find((m) => m.sourceDeliveryId === id)!;
  assert.ok(reply);
  db.exec(`
    ALTER TABLE deliveries DROP COLUMN reason_code;
    ALTER TABLE turn_jobs DROP COLUMN cancel_requested_at;
    ALTER TABLE turn_jobs DROP COLUMN cancel_result;
    ALTER TABLE delivery_supplements DROP COLUMN supplement_text;
    CREATE TABLE native_folders(delivery_id TEXT PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE,folder TEXT NOT NULL);
    PRAGMA user_version=4;
  `);
  return { root, db, store, file, id, reply };
}

test('v4 migration maps old reasons once, keeps worker rows, and skips the writer lock on restart', async (t) => {
  const { db, store, file, id } = await v4Fixture(t);
  db.prepare("UPDATE deliveries SET state='cancelled',error_text='人工结束等待' WHERE id=?").run(id);
  const worker = new DatabaseSync(file);
  try {
    worker.prepare('INSERT INTO turn_jobs(delivery_id,pid) VALUES (?,?)').run(id, process.pid);
    // The worker has already prepared this statement under the old schema.
    const publish = worker.prepare('UPDATE turn_jobs SET response=? WHERE delivery_id=? AND pid=?');
    initSchema(db);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 9);
    assert.equal(store.getDelivery(id)?.reasonCode, 'owner_closed');
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='native_folders'").get(), undefined);
    assert.equal(publish.run('response', id, process.pid).changes, 1);
    assert.equal(
      db.prepare('SELECT response,cancel_result,cancel_requested_at FROM turn_jobs').get()?.response,
      'response',
    );
    assert.deepEqual(db.prepare('SELECT supplement_text FROM delivery_supplements').all(), []);
    db.prepare('UPDATE deliveries SET reason_code=NULL WHERE id=?').run(id);
    db.exec('PRAGMA busy_timeout=10');
    worker.exec('BEGIN IMMEDIATE');
    initSchema(db);
    worker.exec('ROLLBACK');
    assert.equal(db.prepare('SELECT reason_code FROM deliveries WHERE id=?').get(id)?.reason_code, null);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  } finally {
    worker.close();
  }
});

test('failed v4 upgrade rolls back schema, version and old metadata, then retries cleanly', async (t) => {
  const { db, id } = await v4Fixture(t);
  db.prepare("UPDATE deliveries SET error_text='已补充' WHERE id=?").run(id);
  db.exec(
    `CREATE TRIGGER abort_upgrade BEFORE UPDATE ON deliveries BEGIN SELECT RAISE(ABORT,'forced abort'); END;`,
  );
  assert.throws(() => initSchema(db), /forced abort/);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 4);
  assert.equal(
    db.prepare("SELECT 1 FROM pragma_table_info('deliveries') WHERE name='reason_code'").get(),
    undefined,
  );
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='native_folders'").get());
  db.exec('DROP TRIGGER abort_upgrade');
  initSchema(db);
  assert.equal(
    db.prepare('SELECT reason_code FROM deliveries WHERE id=?').get(id)?.reason_code,
    'supplemented',
  );
});

test('legacy blobs can still reference original files, which cleanup leaves intact', async (t) => {
  const { db, root, id, reply, store } = await v4Fixture(t);
  const name = 'legacy.txt';
  const bytes = Buffer.from('abc');
  const folder = path.join(root, 'AgentChat-' + id);
  mkdirSync(folder);
  const file = path.join(folder, name);
  writeFileSync(file, bytes);
  db.prepare(
    'UPDATE bindings SET project_path=? WHERE id=(SELECT binding_id FROM deliveries WHERE id=?)',
  ).run(root, id);
  db.prepare('INSERT INTO native_folders VALUES (?,?)').run(id, folder);
  db.exec(`DROP TABLE message_files;
    CREATE TABLE message_files(id TEXT PRIMARY KEY,message_id TEXT,name TEXT,size INTEGER,mime TEXT,content BLOB);
    PRAGMA user_version=2`);
  db.prepare("INSERT INTO message_files VALUES ('file',?,?,3,'text/plain',?)").run(reply.id, name, bytes);
  initSchema(db);
  assert.equal(store.getMessage(reply.id)?.attachments?.[0].path, file);
  assert.equal((await cleanup(store)).items.length, 0);
  // Once the message points at an independent archive, allow opt-in cleanup of
  // the old identical copy. Never offer an edited project file for deletion.
  const archive = path.join(root, name);
  writeFileSync(archive, bytes);
  db.prepare("UPDATE message_files SET native=0,path=? WHERE id='file'").run(archive);
  assert.deepEqual((await cleanup(store)).items, [{ key: 'drop:' + id, folder }]);
  writeFileSync(file, 'xyz');
  assert.equal((await cleanup(store)).items.length, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

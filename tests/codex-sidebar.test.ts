import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkCodexSidebar } from '../packages/server/src/adapters/codex-sidebar.ts';

function desktop(t: import('node:test').TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-sidebar-'));
  const db = new DatabaseSync(path.join(home, '.codex-global-state.sqlite'));
  t.after(() => {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  db.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key)) WITHOUT ROWID');
  const put = (key: string, value: unknown, scope = 'global') =>
    db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?,?)').run(scope, key, JSON.stringify(value));
  const get = (key: string) =>
    JSON.parse(String(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value));
  const host = 'local:' + home;
  const migration = 'electron-owner-value:app-server-projects-migration-by-host:owner';
  const mapping = 'app-server-project-id-by-legacy-project-id-by-host';
  put(migration, { [host]: { version: 1, projectsMigrated: true, threadAssignmentsMigrated: false } });
  put(mapping, { [host]: {} });
  put('local-projects', {});
  put('thread-project-assignments', {});
  put('thread-project-membership-host-ids', {});
  put('project-order', []);
  put('projectless-thread-ids', []);
  put('unified-sidebar-project-order-v1', ['other'], 'electron-owner-atoms:owner');
  const receipt = { projectId: randomUUID(), roots: ['E:/Work', 'D:/文档'], accountKey: 'fixture' };
  return { home, db, get, put, host, migration, mapping, receipt };
}

test('legacy desktop index mirrors an exact native project once and links each new thread', (t) => {
  const { home, get, host, mapping, receipt } = desktop(t);
  const a = randomUUID(),
    b = randomUUID();
  const id = linkCodexSidebar(receipt, a, '字幕', home)!;
  assert.ok(id);
  assert.equal(linkCodexSidebar({ ...receipt, roots: [...receipt.roots].reverse() }, b, 'second', home), id);
  assert.equal(linkCodexSidebar(receipt, a, 'third', home), id);
  assert.deepEqual(get('project-order'), [id]);
  assert.deepEqual(get('unified-sidebar-project-order-v1'), ['other', 'codex:project:' + id]);
  assert.equal(get('local-projects')[id].name, '字幕');
  assert.deepEqual(get('local-projects')[id].rootPaths, receipt.roots);
  assert.equal(get(mapping)[host][id], receipt.projectId);
  for (const tid of [a, b]) {
    assert.deepEqual(get('thread-project-assignments')[tid], { projectKind: 'local', projectId: id });
    assert.equal(get('thread-project-membership-host-ids')[tid], 'local');
  }
});
test('default and manually moved threads, newer desktops and conflicting roots are not overwritten', (t) => {
  const { home, get, put, host, receipt, migration } = desktop(t);
  const a = randomUUID(),
    b = randomUUID();
  put('thread-project-assignments', { [a]: { projectKind: 'local', projectId: 'other' } });
  put('projectless-thread-ids', [b]);
  for (const tid of [a, b]) assert.equal(linkCodexSidebar(receipt, tid, 'test', home), undefined);
  assert.equal(linkCodexSidebar({ ...receipt, projectId: null }, randomUUID(), 'default', home), undefined);
  assert.deepEqual(get('local-projects'), {});
  const id = linkCodexSidebar(receipt, randomUUID(), 'original', home);
  assert.throws(
    () => linkCodexSidebar({ ...receipt, roots: ['X:/Other'] }, randomUUID(), 'conflict', home),
    RangeError,
  );
  put(migration, { [host]: { version: 1, projectsMigrated: true, threadAssignmentsMigrated: true } });
  assert.equal(linkCodexSidebar(receipt, randomUUID(), 'new', home), undefined);
  assert.deepEqual(get('project-order'), [id]);
  assert.equal(get('thread-project-assignments')[a].projectId, 'other');
});

test('partial desktop flush repairs either order and missing local project without changing its id', (t) => {
  const { home, db, get, put, receipt } = desktop(t);
  const first = randomUUID(),
    second = randomUUID();
  const id = linkCodexSidebar(receipt, first, 'Original', home)!;
  put('project-order', ['before']);
  put('unified-sidebar-project-order-v1', ['other'], 'electron-owner-atoms:owner');
  assert.equal(linkCodexSidebar(receipt, first, 'Old name', home), id);
  assert.deepEqual(get('project-order'), ['before', id]);
  assert.deepEqual(get('unified-sidebar-project-order-v1'), ['other', 'codex:project:' + id]);
  assert.equal(get('local-projects')[id].name, 'Original');
  put('local-projects', {});
  assert.equal(linkCodexSidebar(receipt, second, 'Restored', home), id);
  assert.deepEqual(Object.keys(get('local-projects')), [id]);
  assert.deepEqual(get('project-order'), ['before', id]);
  for (const thread of [first, second]) assert.equal(get('thread-project-assignments')[thread].projectId, id);
  db.exec(
    "CREATE TRIGGER reject_write BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT,'unexpected write'); END",
  );
  assert.equal(linkCodexSidebar(receipt, first, 'No write', home), id);
});

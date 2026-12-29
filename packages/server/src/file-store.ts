import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { secureDirectory } from './credentials.ts';
import { MAX_BYTES, validAttachmentName } from '@agent-chat/shared/files';

type Meta = { id: string; name: string; size: number; sha256: string; path: string };
const roots = new WeakMap<DatabaseSync, string>();
const pending = new WeakMap<DatabaseSync, string[]>();
let testRoot: string | undefined;
export function startFiles(db: DatabaseSync) {
  pending.set(db, []);
}
export function finishFiles(db: DatabaseSync, commit: boolean) {
  const paths = pending.get(db) ?? [];
  pending.delete(db);
  if (!commit)
    for (const file of paths.reverse()) {
      try {
        fs.unlinkSync(file);
      } catch {}
      try {
        fs.rmdirSync(path.dirname(file));
      } catch {}
    }
}

function rootFor(db: DatabaseSync) {
  const cached = roots.get(db);
  if (cached) return cached;
  const location = db.location();
  let root: string;
  if (location) {
    root = location + '.history';
    secureDirectory(root);
  } else {
    if (!testRoot) {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-memory-'));
      secureDirectory(temp);
      process.once('exit', () => fs.rmSync(temp, { recursive: true, force: true }));
      testRoot = temp;
    }
    root = fs.mkdtempSync(path.join(testRoot, 'db-'));
  }
  root = fs.realpathSync.native(root);
  roots.set(db, root);
  return root;
}

function diskName(name: string, id: string) {
  // Keep display names intact, including uploads from non-Windows hosts.
  if (
    !validAttachmentName(name) ||
    /[<>:"|?*]|[. ]$/.test(name) ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name) ||
    Buffer.byteLength(name) > 220
  )
    return id + (/\.[a-z0-9]{1,12}$/i.exec(name)?.[0] ?? '');
  return name;
}

function folderFor(db: DatabaseSync, room: string, msg: string) {
  if (!/^[a-z0-9_-]+$/i.test(room) || !/^[a-z0-9_-]+$/i.test(msg)) throw Error('无效消息路径');
  let dir = rootFor(db);
  for (const part of [room, 'attachments', msg]) {
    dir = path.join(dir, part);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync.native(dir) !== dir) throw Error('附件目录无效');
  }
  return dir;
}

// Only call with a server-indexed path or a path already scoped to the bound project.
// Local references follow edits. Managed uploads retain their original digest.
export function verifiedBytes(file: Pick<Meta, 'path' | 'size'> & { sha256?: string }) {
  try {
    if (!path.isAbsolute(file.path) || /^[/\\]{2}/.test(file.path)) return;
    const before = fs.lstatSync(file.path);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.size !== file.size ||
      file.size > MAX_BYTES ||
      fs.realpathSync.native(file.path) !== file.path
    )
      return;
    const fd = fs.openSync(file.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const st = fs.fstatSync(fd);
      if (st.ino !== before.ino || st.dev !== before.dev || st.nlink !== 1 || st.size !== file.size) return;
      const data = Buffer.alloc(file.size);
      if (
        fs.readSync(fd, data, 0, file.size, 0) === file.size &&
        (!file.sha256 || createHash('sha256').update(data).digest('hex') === file.sha256)
      )
        return data;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* Moved, deleted, or inaccessible. */
  }
}

export function currentSize(file: { path: string; size: number; native: number }) {
  if (file.native) {
    try {
      const st = fs.lstatSync(file.path);
      if (st.isFile()) return st.size;
    } catch {
      /* Keep message metadata available even if the file was moved. */
    }
  }
  return file.size;
}

const lastPage = new WeakMap<DatabaseSync, { key: string; bytes: Buffer; until: number }>();
export function fileBytes(db: DatabaseSync, id: string, range?: { offset: number; count: number }) {
  const row = db.prepare('SELECT path,size,sha256,native FROM message_files WHERE id=?').get(id) as
    { path: string; size: number; sha256: string; native: number } | undefined;
  if (!row) return;
  const file = { path: row.path, size: currentSize(row), sha256: row.native ? undefined : row.sha256 };
  if (!range) return verifiedBytes(file);
  const { offset, count } = range;
  if (offset < 0 || offset >= file.size || count < 1) return;
  if (!offset && count >= file.size) return verifiedBytes(file);
  try {
    const st = fs.lstatSync(file.path, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || fs.realpathSync.native(file.path) !== file.path) return;
    const key = JSON.stringify([
      id,
      file.path,
      file.sha256,
      String(st.ino),
      String(st.dev),
      String(st.size),
      String(st.mtimeNs),
      String(st.ctimeNs),
    ]);
    const previous = lastPage.get(db);
    const bytes =
      previous && previous.key === key && previous.until > Date.now() ? previous.bytes : verifiedBytes(file);
    if (!bytes) return;
    if (offset + count < bytes.length) lastPage.set(db, { key, bytes, until: Date.now() + 15000 });
    else lastPage.delete(db);
    return bytes.subarray(offset, offset + count);
  } catch {
    return;
  }
}

export function saveFile(
  db: DatabaseSync,
  msg: string,
  id: string,
  name: string,
  mime: string,
  bytes: Uint8Array,
  sha256: string,
  migrating = false,
  origin?: string,
  reference?: string,
) {
  const source = db
    .prepare(
      `SELECT m.room_id,b.project_path,b.product,b.native_session_id FROM messages m
       LEFT JOIN deliveries d ON d.id=m.source_delivery_id LEFT JOIN bindings b ON b.id=d.binding_id WHERE m.id=?`,
    )
    .get(msg);
  if (!source) throw Error('消息不存在');
  const size = bytes.byteLength;
  const safe = diskName(name, id);
  let file = reference ?? '';
  // Host-reported images can arrive as bytes with an optional saved path.
  if (!file && origin && typeof origin === 'string' && source.project_path && !/^[/\\]{2}/.test(origin)) {
    const project = String(source.project_path);
    const candidate = path.resolve(project, origin);
    const allowed = [project];
    if (source.product === 'codex' && /^[a-f0-9-]{36}$/i.test(String(source.native_session_id)))
      allowed.push(
        path.resolve(
          process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
          'generated_images',
          String(source.native_session_id),
        ),
      );
    if (
      !candidate.slice(2).includes(':') &&
      allowed.some((root) => path.isAbsolute(root) && candidate.startsWith(path.resolve(root) + path.sep)) &&
      verifiedBytes({ path: candidate, size, sha256 })
    )
      file = candidate;
  }
  const native = !!file;
  if (!file) {
    const dir = folderFor(db, String(source.room_id), msg);
    file = path.join(dir, safe);
    if (fs.existsSync(file) && !(migrating && verifiedBytes({ path: file, size, sha256 })))
      file = path.join(dir, id + (/\.[a-z0-9]{1,12}$/i.exec(safe)?.[0] ?? ''));
    if (!(migrating && verifiedBytes({ path: file, size, sha256 }))) {
      const fd = fs.openSync(file, 'wx', 0o600);
      pending.get(db)?.push(file);
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  db.prepare(
    'INSERT INTO message_files(id,message_id,name,mime,size,sha256,path,native) VALUES(?,?,?,?,?,?,?,?)',
  ).run(id, msg, name, mime, size, sha256, file, +native);
}

export function migrateFiles(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('message_files') WHERE name='content'").get()) return;
  db.exec(`ALTER TABLE message_files RENAME TO legacy_files;
 CREATE TABLE message_files(
 id TEXT PRIMARY KEY,message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
 name TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,path TEXT NOT NULL,native INTEGER NOT NULL DEFAULT 0);`);
  // Reuse an original file only when the archived byte-for-byte copy matches.
  // Current message writes have no dependency on the retired folder index.
  const folders = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='native_folders'").get()
    ? db.prepare(`SELECT n.folder FROM messages m JOIN native_folders n ON n.delivery_id=m.source_delivery_id
        WHERE m.id=?`)
    : undefined;
  for (const row of db
    .prepare('SELECT id,message_id,name,mime,size,content FROM legacy_files ORDER BY rowid')
    .iterate()) {
    if (!(row.content instanceof Uint8Array) || row.content.byteLength !== row.size)
      throw Error('原附件数据不完整');
    const hash = createHash('sha256').update(row.content).digest('hex');
    const msg = String(row.message_id);
    const name = String(row.name);
    const id = String(row.id);
    const folder = folders?.get(msg)?.folder;
    let reference: string | undefined;
    if (typeof folder === 'string' && diskName(name, id) === name) {
      const candidate = path.join(folder, name);
      if (verifiedBytes({ path: candidate, sha256: hash, size: row.content.byteLength }))
        reference = candidate;
    }
    saveFile(db, msg, id, name, String(row.mime), row.content, hash, true, undefined, reference);
  }
  db.exec('DROP TABLE legacy_files;CREATE INDEX files_by_message ON message_files(message_id)');
}

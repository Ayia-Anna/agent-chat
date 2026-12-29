import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { dropRoot, isDropFolder } from './native-exports.ts';
import { finishedTree } from './worktrees.ts';
import type { RoomStore } from './store.ts';

async function publishedFolder(store: RoomStore, id: string, remove: boolean) {
  const delivery = store.getDelivery(id);
  if (delivery?.state !== 'published') return;
  if (
    store.db
      .prepare(
        'SELECT 1 FROM message_files f JOIN messages m ON f.message_id=m.id WHERE m.source_delivery_id=? AND f.native=1',
      )
      .get(id)
  )
    return;
  const binding = store.getBinding(delivery.bindingId);
  const entry = store.db.prepare('SELECT folder FROM native_folders WHERE delivery_id=?').get(id);
  if (!binding || !entry) return;
  const folder = String(entry.folder);
  const root = await fs.realpath(dropRoot(binding));
  if (!isDropFolder(root, id, folder)) return;
  const names = await fs.readdir(folder);
  if (names.length > 7) return;
  const snapshot = store.db
    .prepare(`SELECT f.size,f.sha256 FROM message_files f JOIN messages m ON m.id=f.message_id
    WHERE m.source_delivery_id=? AND f.name=?`);
  const safe = [];
  for (const name of names) {
    const file = path.join(folder, name);
    const st = await fs.lstat(file);
    const original =
      name === '.gitignore' && path.dirname(folder) === root
        ? { size: 2, sha256: createHash('sha256').update('*\n').digest('hex') }
        : snapshot.get(id, name);
    if (!st.isFile() || st.nlink !== 1 || !original || st.size !== original.size) return;
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    if (digest.digest('hex') !== original.sha256) return;
    safe.push({ file, st });
  }
  if (remove) {
    for (const { file, st } of safe) {
      if (!isDropFolder(root, id, folder)) throw Error('目录变化');
      const current = await fs.lstat(file);
      if (current.ino !== st.ino || current.ctimeMs !== st.ctimeMs || current.nlink !== 1)
        throw Error('文件变化');
      await fs.unlink(file);
    }
    await fs.rmdir(folder);
  }
  return folder;
}

export async function cleanup(store: RoomStore, selection?: unknown) {
  const remove = selection !== undefined;
  if (
    remove &&
    (!Array.isArray(selection) || selection.some((k) => typeof k !== 'string') || selection.length > 100)
  )
    throw new RangeError('请重新预览清理范围');
  const ids = remove ? new Set(selection as string[]) : undefined;
  const items = [];
  // Only older installations with recorded delivery folders can have this index.
  const legacy = store.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='native_folders'")
    .get();
  const rows = store.db
    .prepare(
      `SELECT 'tree' kind,id FROM worktrees WHERE archived=1
    ${
      legacy
        ? `UNION ALL SELECT 'drop',delivery_id FROM native_folders
      JOIN deliveries ON deliveries.id=delivery_id WHERE deliveries.state='published'`
        : ''
    }`,
    )
    .all();
  for (const row of rows) {
    const id = String(row.id),
      key = row.kind + ':' + id;
    if (ids && !ids.has(key)) continue;
    try {
      const folder =
        row.kind === 'tree'
          ? await finishedTree(store, id, remove)
          : await publishedFolder(store, id, remove);
      if (folder) items.push({ key, folder });
      if (items.length === 100) break;
    } catch {
      /* Unavailable or modified resources are never force removed. */
    }
  }
  return { items, skipped: ids ? ids.size - items.length : 0 };
}

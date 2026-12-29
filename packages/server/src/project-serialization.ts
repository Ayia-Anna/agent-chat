import type { RoomStore } from './store.ts';
import { folderSetKey } from './project-folders.ts';

// A folder set can be shared by several named projects. The default workspace
// has no source folders and must never accidentally lock every default room.
function project(store: RoomStore, roomId: string) {
  const row = store.db
    .prepare(
      `
    SELECT p.folders_json,p.project_id,p.revision
    FROM rooms r JOIN projects p ON p.mode=r.mode AND p.name=r.project_name
    WHERE r.id=? AND r.mode='live' AND p.name<>'默认项目'
  `,
    )
    .get(roomId);
  if (!row) return;
  const folders: string[] = JSON.parse(String(row.folders_json));
  if (!folders.length) return;
  return { key: folderSetKey(folders), projectId: String(row.project_id), revision: Number(row.revision) };
}

function isEnabled(store: RoomStore, key: string) {
  return !!store.db.prepare('SELECT 1 FROM serialized_projects WHERE folder_key=?').get(key);
}

// A renamed or duplicate project keeps the shared setting. Do not retain
// paths or implicitly re-enable a setting after the last project is removed.
export function pruneProjectSerialization(store: RoomStore) {
  const rows = store.db.prepare('SELECT folder_key FROM serialized_projects').all();
  if (!rows.length) return;
  const unused = new Set(rows.map((row) => String(row.folder_key)));
  for (const row of store.db.prepare("SELECT folders_json FROM projects WHERE mode='live'").all())
    unused.delete(folderSetKey(JSON.parse(String(row.folders_json))));
  const remove = store.db.prepare('DELETE FROM serialized_projects WHERE folder_key=?');
  for (const key of unused) remove.run(key);
}

export function projectSerialKey(store: RoomStore, roomId: string): string | null {
  const current = project(store, roomId);
  return current && isEnabled(store, current.key) ? current.key : null;
}

export function projectSerialization(store: RoomStore, roomId: string) {
  const current = project(store, roomId);
  if (!current) return;
  const { key, projectId, revision } = current;
  return { projectId, revision, enabled: isEnabled(store, key) };
}

export function setProjectSerialization(
  store: RoomStore,
  roomId: string,
  enabled: unknown,
  expected?: { projectId: unknown; revision: unknown },
) {
  if (typeof enabled !== 'boolean') throw new RangeError('无效的跨群排队设置');
  store.transaction(() => {
    const current = project(store, roomId);
    if (!current) throw new RangeError('仅有源文件夹的真实项目支持跨群排队');
    if (expected && (current.projectId !== expected.projectId || current.revision !== expected.revision))
      throw new RangeError('群聊所属项目或源文件夹已更改，请刷新后重试');
    if (enabled)
      store.db.prepare('INSERT OR IGNORE INTO serialized_projects(folder_key) VALUES (?)').run(current.key);
    else store.db.prepare('DELETE FROM serialized_projects WHERE folder_key=?').run(current.key);
    store.emitEvent(null, 'dispatch.updated', {});
  });
}

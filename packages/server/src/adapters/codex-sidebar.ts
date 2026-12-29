import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { folderSetKey } from '../project-folders.ts';
import type { CodexProjectReceipt } from './codex-projects.ts';

type LocalProject = { id: string; name: string; rootPaths: string[]; createdAt: number; updatedAt: number };
const mappingKey = 'app-server-project-id-by-legacy-project-id-by-host';
const migrationPrefix = 'electron-owner-value:app-server-projects-migration-by-host:';

// Some Windows builds still render the legacy project index after project/list
// has migrated. Only add missing links for a verified, locally created thread.
// Never replace an assignment, change access roots, or edit the thread database.
export function linkCodexSidebar(
  receipt: CodexProjectReceipt,
  threadId: string,
  name: string,
  home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
) {
  const { projectId, roots } = receipt;
  if (!projectId || !roots.length || !/^[a-f0-9-]{36}$/i.test(threadId)) return;
  const filename = path.join(home, '.codex-global-state.sqlite');
  if (!fs.existsSync(filename) || fs.lstatSync(filename).isSymbolicLink()) return;
  const db = new DatabaseSync(filename, { allowExtension: false });
  try {
    db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
    const get = db.prepare('SELECT value FROM settings WHERE scope=? AND key=?');
    function read<T>(key: string, scope = 'global'): T | undefined {
      const v = get.get(scope, key)?.value;
      return typeof v === 'string' ? JSON.parse(v) : undefined;
    }
    const host = 'local:' + home;
    const owners = db
      .prepare("SELECT key,value FROM settings WHERE scope='global' AND key LIKE ?")
      .all(migrationPrefix + '%')
      .filter((row) => {
        const migration = JSON.parse(String(row.value))[host];
        return (
          migration?.version === 1 &&
          migration.projectsMigrated === true &&
          migration.threadAssignmentsMigrated === false
        );
      });
    if (owners.length !== 1) return;
    const ownerScope = 'electron-owner-atoms:' + String(owners[0].key).slice(migrationPrefix.length);
    const projects = read<Record<string, LocalProject>>('local-projects');
    const order = read<string[]>('project-order');
    const side = read<string[]>('unified-sidebar-project-order-v1', ownerScope);
    const map = read<Record<string, Record<string, string>>>(mappingKey);
    const assignments = read<Record<string, { projectId: string; projectKind: string }>>(
      'thread-project-assignments',
    );
    const hosts = read<Record<string, string>>('thread-project-membership-host-ids');
    const excluded = read<string[]>('projectless-thread-ids');
    if (
      !projects ||
      !map?.[host] ||
      !assignments ||
      !hosts ||
      [projects, map[host], assignments, hosts].some((v) => typeof v !== 'object' || Array.isArray(v)) ||
      !Array.isArray(order) ||
      !Array.isArray(excluded) ||
      excluded.includes(threadId) ||
      (hosts[threadId] && hosts[threadId] !== 'local') ||
      (side && !Array.isArray(side))
    )
      return;
    const matches = Object.values(projects).filter((p) => folderSetKey(p.rootPaths) === folderSetKey(roots));
    const known = Object.keys(map[host]).filter((id) => map[host][id] === projectId);
    // A running desktop can flush an old copy of just one settings key.
    // Retain the original desktop id so other threads stay in the same project.
    const previous = assignments[threadId];
    if (previous && previous.projectKind !== 'local') return;
    if (known.length > 1 || (!known.length && matches.length > 1)) return;
    const mapped = known[0];
    const found = mapped ? projects[mapped] : matches[0];
    if (
      (mapped && (found ? !matches.includes(found) || found.id !== mapped : matches.length > 0)) ||
      (found && (projects[found.id] !== found || (map[host][found.id] && map[host][found.id] !== projectId)))
    )
      throw new RangeError('Codex 桌面项目映射与目录不一致，已保留原设置');
    const id = mapped ?? found?.id ?? randomUUID();
    if (previous && previous.projectId !== id) return;
    const sideId = 'codex:project:' + id;
    if (
      found &&
      previous &&
      hosts[threadId] === 'local' &&
      mapped &&
      order.includes(id) &&
      (!side || side.includes(sideId))
    )
      return id;
    const write = db.prepare('UPDATE settings SET value=? WHERE scope=? AND key=?');
    function save(key: string, value: unknown, scope = 'global') {
      const raw = JSON.stringify(value);
      if (get.get(scope, key)?.value !== raw && write.run(raw, scope, key).changes !== 1)
        throw Error('Codex 桌面项目索引已变化');
    }
    if (!found) {
      const now = Date.now();
      projects[id] = { id, name, rootPaths: roots, createdAt: now, updatedAt: now };
      save('local-projects', projects);
    }
    if (!order.includes(id)) save('project-order', [...order, id]);
    if (side && !side.includes(sideId))
      save('unified-sidebar-project-order-v1', [...side, sideId], ownerScope);
    map[host][id] = projectId;
    assignments[threadId] = { projectKind: 'local', projectId: id };
    hosts[threadId] = 'local';
    save(mappingKey, map);
    save('thread-project-assignments', assignments);
    save('thread-project-membership-host-ids', hosts);
    db.exec('COMMIT');
    return id;
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
}

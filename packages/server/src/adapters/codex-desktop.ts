import { readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CodexProjectReceipt } from './codex-projects.ts';
import { folderSetKey } from '../project-folders.ts';

// thread/read from a second app-server doesn't expose the owning process's
// permissions. The local state cache is only a hint for reusing its queue.
// Never edit that cache, or infer write access from a project's name.
export function desktopHasProjectWrite(
  threadId: string,
  project: CodexProjectReceipt,
  home = process.env.CODEX_SQLITE_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
) {
  let db: DatabaseSync | undefined;
  try {
    const latest = readdirSync(home)
      .map((name) => /^state_(\d+)\.sqlite$/.exec(name))
      .filter((m) => m !== null)
      .sort((a, b) => Number(b[1]) - Number(a[1]))[0];
    if (!latest) return false;
    db = new DatabaseSync(path.join(home, latest[0]), { readOnly: true, allowExtension: false });
    const cwd = db
      .prepare('PRAGMA table_info(threads)')
      .all()
      .some((c) => c.name === 'cwd');
    const row = db
      .prepare(
        'SELECT sandbox_policy' +
          (cwd ? ',cwd' : '') +
          ' FROM threads WHERE id=? AND project_id=? AND archived=0',
      )
      .get(threadId, project.projectId);
    if (typeof row?.sandbox_policy !== 'string') return false;
    const policy = JSON.parse(row.sandbox_policy);
    if (['workspaceWrite', 'workspace-write', 'workspace_write'].includes(policy.type)) {
      const extra = policy.writableRoots ?? policy.writable_roots ?? [];
      if (
        typeof row.cwd !== 'string' ||
        !path.isAbsolute(row.cwd) ||
        !Array.isArray(extra) ||
        !extra.every((v) => typeof v === 'string' && path.isAbsolute(v))
      )
        return false;
      return (
        folderSetKey([row.cwd]) === folderSetKey([project.roots[0]]) &&
        folderSetKey([row.cwd, ...extra]) === folderSetKey(project.roots)
      );
    }
    if (policy.type !== 'managed' || policy.file_system?.type !== 'restricted') return false;
    const roots: string[] = [];
    for (const rule of policy.file_system.entries) {
      if (rule.access !== 'write') continue;
      // Standard workspaceWrite also grants the two host temp locations.
      // Neither is a project root. Never ignore a literal extra path.
      if (rule.path.type === 'special' && ['tmpdir', 'slash_tmp'].includes(rule.path.value?.kind)) continue;
      if (rule.path.type !== 'path' || typeof rule.path.path !== 'string') return false;
      roots.push(rule.path.path);
    }
    return roots.length > 0 && folderSetKey(roots) === folderSetKey(project.roots);
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

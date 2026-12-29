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
    db = new DatabaseSync(path.join(home, 'state_5.sqlite'), { readOnly: true, allowExtension: false });
    const row = db
      .prepare('SELECT sandbox_policy FROM threads WHERE id=? AND project_id=? AND archived=0')
      .get(threadId, project.projectId);
    if (typeof row?.sandbox_policy !== 'string') return false;
    const policy = JSON.parse(row.sandbox_policy);
    if (policy.type !== 'managed' || policy.file_system?.type !== 'restricted') return false;
    const roots: string[] = [];
    for (const rule of policy.file_system.entries) {
      if (rule.access !== 'write') continue;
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

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { normalizeWorkspacePath } from '@agent-chat/shared';

// Folder order determines the launch cwd, but does not change project identity.
function folderKey(value: string) {
  const p = normalizeWorkspacePath(value);
  return p.origin === 'windows' ? p.canonical.toLowerCase() : p.canonical;
}

export function folderSetKey(folders: string[]) {
  return JSON.stringify([...new Set(folders.map(folderKey))].sort());
}

export function projectFolders(input: unknown, demo: boolean): string[] {
  if (!Array.isArray(input) || !input.length) throw new RangeError('请至少添加一个源文件夹');
  const folders = new Map<string, string>();
  for (const raw of input) {
    if (typeof raw !== 'string' || !raw.trim() || /[\x00-\x1f]/.test(raw))
      throw new RangeError('文件夹路径无效');
    const value = raw.trim();
    const windows = /^(?:[a-z]:[\\/]|[\\/]{2}(?![.?][\\/])[^\\/]+[\\/][^\\/]+)/i.test(value);
    const posix = /^\/(?!\/)/.test(value);
    if (!(demo ? windows || posix : process.platform === 'win32' ? windows : posix))
      throw new RangeError('请填写本机文件夹的绝对路径');
    let folder: string;
    if (demo) {
      // Example workspaces may use fictitious paths. Do not access the file system.
      folder = normalizeWorkspacePath((windows ? path.win32 : path.posix).normalize(value)).canonical;
    } else {
      try {
        folder = fs.realpathSync.native(value);
        if (!fs.statSync(folder).isDirectory()) throw Error();
      } catch {
        throw new RangeError('文件夹不存在或不可访问，请检查路径：' + value);
      }
    }
    const key = folderKey(folder);
    if (!folders.has(key)) folders.set(key, folder);
  }
  return [...folders.values()];
}

// The service's installation directory and database must never be implicit project roots.
export function defaultDirectory() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
  const folder = path.join(base, 'AgentChat', 'DefaultWorkspace');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  return fs.realpathSync.native(folder);
}

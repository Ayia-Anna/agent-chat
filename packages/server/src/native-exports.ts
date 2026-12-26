import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Outputs } from './outputs.ts';
import { MAX_BYTES, MAX_FILES, toolPath, type Upload } from './attachments.ts';
import type { BindingRecord } from '@agent-chat/shared';

// Only owner-confirmed output deliveries get a new, non-reusable drop folder.
export function newDrop(binding: BindingRecord, delivery: string) {
  const root = ['codex', 'antigravity'].includes(binding.product) ? binding.projectPath : os.homedir();
  if (!path.isAbsolute(root) || root.startsWith('\\\\') || !/^del_[\da-f]{12}$/.test(delivery))
    throw Error('无效产物位置');
  const parent = path.join(fs.realpathSync.native(root), '.agent-chat-drops');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(parent).isSymbolicLink() || fs.realpathSync.native(parent) !== parent)
    throw Error('交付根目录不能包含链接');
  const ignore = path.join(parent, '.gitignore');
  try {
    fs.writeFileSync(ignore, '*\n', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const st = fs.lstatSync(ignore);
    if (!st.isFile() || st.nlink !== 1 || st.size !== 2 || fs.readFileSync(ignore, 'utf8') !== '*\n')
      throw Error('交付目录的忽略配置已改变');
  }
  // Preserve the leaf name expected by already installed Antigravity hooks.
  const folder = path.join(parent, 'AgentChat-' + delivery);
  fs.mkdirSync(folder, { mode: 0o700 });
  return folder;
}

export function isDropFolder(root: string, id: string, folder: string) {
  if (!/^del_[a-f0-9]{12}$/.test(id)) return false;
  const leaf = 'AgentChat-' + id;
  return (
    (folder === path.join(root, leaf) || folder === path.join(root, '.agent-chat-drops', leaf)) &&
    fs.realpathSync.native(folder) === folder &&
    !fs.lstatSync(folder).isSymbolicLink()
  );
}

// The desktop may already own the turn. Revoke creation rights on this one
// disposable directory only. Never recurse, follow links, or edit project ACLs.
export function sealDrop(binding: BindingRecord, id: string, folder: string) {
  try {
    if (!/^del_[a-f0-9]{12}$/.test(id) || !['codex', 'antigravity'].includes(binding.product)) return false;
    const root = fs.realpathSync.native(binding.projectPath);
    if (!isDropFolder(root, id, folder)) return false;
    const stat = fs.lstatSync(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (process.platform === 'win32') {
      const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
      execFileSync(exe, [folder, '/deny', '*S-1-1-0:(WD,AD)', '/L'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 2500,
      });
    } else fs.chmodSync(folder, 0o500);
    return true;
  } catch {
    return false;
  }
}

export function nativeHint(folder: string) {
  return (
    'Agent Chat 房主本轮授权按当前问题使用原生生图及新建文件工具。原生生图只用内置生图工具，不用代码、SVG 或外部服务代替。若无工具请说明。新建文件只写入此专属目录的顶层：' +
    folder +
    ' 。目录不可写时立即停止，不要重试、换路径、修改权限或重建目录。不读取或改写已有文件，不执行其他任务，不使用 ac-file。在最终答复说明成果或失败原因。目录中的文件会自动发回本群，需要其他成员接手时可给出完整文件路径。\n'
  );
}

export function collectDrop(folder: string, base: Upload[] = [], registered?: ReadonlySet<string>) {
  const outputs = new Outputs();
  try {
    if (fs.realpathSync.native(folder) !== folder || fs.lstatSync(folder).isSymbolicLink()) throw Error();
    const dir = fs.opendirSync(folder);
    try {
      for (let i = 0; i < 64; i++) {
        const entry = dir.readSync();
        if (!entry) break;
        if (entry.name === '.gitignore') continue;
        if (outputs.files.length >= MAX_FILES) {
          outputs.skipped = true;
          break;
        }
        if (
          (registered && !registered.has(entry.name)) ||
          !entry.isFile() ||
          entry.name.startsWith('.') ||
          entry.name.includes(':')
        ) {
          outputs.skipped = true;
          continue;
        }
        const file = path.join(folder, entry.name);
        try {
          const meta = fs.lstatSync(file);
          if (
            !meta.isFile() ||
            meta.nlink !== 1 ||
            meta.size === 0 ||
            meta.size > MAX_BYTES - outputs.size ||
            fs.realpathSync.native(file) !== file
          )
            throw Error();
          const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
          try {
            const actual = fs.fstatSync(fd);
            if (
              actual.ino !== meta.ino ||
              actual.dev !== meta.dev ||
              actual.nlink !== 1 ||
              actual.size !== meta.size
            )
              throw Error();
            const buf = Buffer.alloc(meta.size);
            if (
              fs.readSync(fd, buf, 0, buf.length, 0) !== buf.length ||
              fs.fstatSync(fd).mtimeMs !== actual.mtimeMs
            )
              throw Error();
            outputs.add(entry.name, buf.toString('base64'));
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          outputs.skipped = true;
        }
      }
    } finally {
      dir.closeSync();
    }
  } catch {
    outputs.skipped = true;
  }
  for (const f of base) {
    if (!outputs.files.some((x) => x.name === f.name || x.data === f.data))
      outputs.add(f.name, f.data, f[toolPath]);
  }
  return outputs;
}

// Only the fresh, single-delivery folder can qualify for host pre-approval.
export function antigravityWrite(store: import('./store.ts').RoomStore, conversation: string, file: string) {
  if (process.platform === 'win32') {
    file = file.replaceAll('/', '\\');
    if (!/^[a-z]:\\/i.test(file)) return false;
  }
  if (!path.isAbsolute(file) || path.normalize(file) !== file || file.includes('..' + path.sep)) return false;
  const name = path.basename(file);
  let folder = path.dirname(file);
  try {
    if (fs.lstatSync(folder).isSymbolicLink()) return false;
    // Compare actual filesystem paths, never lowercase untrusted path components.
    if (process.platform === 'win32') folder = fs.realpathSync.native(folder);
  } catch {
    return false;
  }
  const id = /^AgentChat-(del_[a-f0-9]{12})$/.exec(path.basename(folder))?.[1];
  if (
    !id ||
    !name ||
    name.startsWith('.') ||
    /[<>:"|?*\\/\x00-\x1f]/.test(name) ||
    /[. ]$/.test(name) ||
    /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)
  )
    return false;
  return store.transaction(() => {
    const del = store.getDelivery(id);
    if (!del || !['queued_not_woken', 'accepted', 'running'].includes(del.state)) return false;
    const seat = store.getMember(del.targetMemberId),
      binding = store.getBinding(del.bindingId);
    if (
      !binding ||
      binding.product !== 'antigravity' ||
      binding.nativeSessionId !== conversation ||
      binding.isDemo ||
      binding.bindingEpoch !== del.bindingEpoch ||
      binding.status !== 'active' ||
      seat?.bindingId !== binding.id ||
      seat.leftAt ||
      seat.paused ||
      !seat.allowExports ||
      store.getRoom(del.roomId)?.status !== 'active' ||
      store.getConnectorConfig('antigravity', false)?.enabled === false
    )
      return false;
    const grant = store.db
      .prepare(
        `SELECT a.resolved_by FROM native_folders f
      JOIN reply_challenges c ON c.delivery_id=f.delivery_id
      JOIN delivery_approvals da ON da.delivery_id=f.delivery_id JOIN approvals a ON a.id=da.approval_id
      JOIN deliveries d ON d.id=f.delivery_id JOIN rounds r ON r.id=d.round_id JOIN topics t ON t.id=r.topic_id
      WHERE f.delivery_id=? AND f.folder=? AND a.status='allowed' AND a.tool_name='native_output'
      AND t.schedule_epoch=d.schedule_epoch AND (t.deadline_at IS NULL OR t.deadline_at>?)`,
      )
      .get(id, folder, new Date().toISOString());
    if (!grant || (grant.resolved_by === 'policy' && !seat.autoApprove?.includes('native_output')))
      return false;
    try {
      if (
        fs.realpathSync.native(folder) !== folder ||
        fs.lstatSync(folder).isSymbolicLink() ||
        fs.lstatSync(file, { throwIfNoEntry: false })
      )
        return false;
      // Pending grants already occupy slots, even before the host writes to disk.
      const reserved = new Set(
        store.db
          .prepare('SELECT name FROM native_writes WHERE delivery_id=?')
          .all(id)
          .map((row) => String(row.name).toUpperCase()),
      );
      for (const entry of fs.readdirSync(folder)) {
        if (entry !== '.gitignore') reserved.add(entry.toUpperCase());
      }
      if (reserved.size >= MAX_FILES || reserved.has(name.toUpperCase())) return false;
    } catch {
      return false;
    }
    return !!store.db
      .prepare(
        `INSERT OR IGNORE INTO native_writes
      SELECT ?,?,? WHERE (SELECT count(*) FROM native_writes WHERE delivery_id=?) < ?`,
      )
      .run(id, name, new Date().toISOString(), id, MAX_FILES).changes;
  });
}

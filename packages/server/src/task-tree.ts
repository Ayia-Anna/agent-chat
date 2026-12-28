import { runTaskTests } from './task-tests.ts';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RoomStore } from './store.ts';

type Tree = {
  task_id: string;
  repo: string;
  folder: string;
  base: string;
  allowed: string;
  verified: string | null;
  report: string | null;
};
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const busy = new Set<string>();
const git = async (cwd: string, ...args: string[]) => {
  try {
    const { stdout } = await promisify(execFile)(
      'git',
      ['-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false', '--literal-pathspecs', ...args],
      { cwd, windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024 },
    );
    return stdout;
  } catch (e) {
    throw new RangeError(
      'Git 操作失败 · ' +
        String((e as { stderr?: string }).stderr || '检查仓库、基准提交和补丁大小').slice(0, 500),
    );
  }
};
function tree(store: RoomStore, id: string) {
  return store.db.prepare('SELECT * FROM task_trees WHERE task_id=?').get(id) as Tree | undefined;
}
function target(folder: string, name: string) {
  if (
    !name ||
    name.length > 240 ||
    name
      .split('/')
      .some(
        (x) =>
          !x ||
          x.startsWith('.') ||
          /[ .]$|[\\:*?"<>|\x00-\x1f]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(x),
      )
  )
    throw new RangeError('请指定工作树内单个普通文件，不能使用隐藏文件或特殊路径');
  const file = path.join(folder, ...name.split('/'));
  if (!fs.existsSync(path.dirname(file)) || fs.realpathSync(path.dirname(file)) !== path.dirname(file))
    throw new RangeError('父目录不存在或包含链接');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024))
    throw new RangeError('文件过大或不是独立普通文件');
  return { file, baseline: stat ? hash(fs.readFileSync(file)) : 'empty' };
}
async function snapshot(t: Tree) {
  if ((await git(t.folder, 'rev-parse', 'HEAD')).trim() !== t.base) throw new RangeError('工作树基准已改变');
  const changed = (await git(t.folder, 'diff', '--name-only', '-z', 'HEAD', '--')).split('\0');
  const added = (await git(t.folder, 'ls-files', '--others', '-z')).split('\0');
  const names = t.allowed.split('\n');
  if ([...changed, ...added].some((x) => x && !names.includes(x)))
    throw new RangeError('检测到范围外文件变更，暂停复核');
  const items = names.map((name) => target(t.folder, name));
  let diff = await git(t.folder, 'diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', ...names);
  for (const [i, name] of names.entries()) {
    if (added.includes(name))
      diff += '+ 新文件 ' + name + '\n' + fs.readFileSync(items[i].file, 'utf8') + '\n';
  }
  if (Buffer.byteLength(diff) > 1024 * 1024) throw new RangeError('补丁超过 1 MiB，请拆分任务');
  return { diff, version: hash(JSON.stringify([t.base, names, items.map((x) => x.baseline), diff])) };
}

export async function workspace(store: RoomStore, id: string, body: Record<string, unknown>) {
  const task = store.getTask(id);
  if (!task || busy.has(id)) throw new RangeError('任务不存在或正在处理');
  busy.add(id);
  try {
    let t = tree(store, id);
    const action = body.action;
    const assignee=store.getMember(task.assigneeMemberId);
    if(action!=='read' && (!assignee || assignee.paused || assignee.leftAt || store.getRoom(task.roomId)?.status!=='active'))
      throw new RangeError('任务负责人或群聊已停用');
    if (action === 'create') {
      if (
        t ||
        task.status !== 'in_progress' ||
        body.confirmed !== true ||
        store.getRoom(task.roomId)?.mode !== 'live'
      )
        throw new RangeError('仅真实工作区进行中的任务可创建一次工作树');
      const root = String(body.repo || '');
      if (!path.isAbsolute(root) || !fs.existsSync(root) || root.startsWith('\\\\'))
        throw new RangeError('请选择本机可信 Git 仓库');
      const repo = fs.realpathSync(root),
        names = Array.isArray(body.allowed) ? body.allowed : String(body.allowed || '').split(/\r?\n/);
      if (
        !names.length ||
        names.length > 16 ||
        names.some((n) => typeof n !== 'string' || !n.trim()) ||
        new Set(names.map((n) => n.toLowerCase())).size !== names.length
      )
        throw new RangeError('允许 1～16 个不同路径');
      const room=store.getRoom(task.roomId)!;
      const folders=store.getProjectFolders(room.mode,room.projectName);
      if(room.projectName!=='默认项目' && !folders.includes(repo))
        throw new RangeError('请选择该项目的源文件夹作为仓库根目录');
      const allowed = names.join('\n');
      if ((await git(repo, 'rev-parse', '--show-prefix')).trim()) throw new RangeError('请填写 Git 根目录');
      for (const name of names) target(repo, name);
      const base = (await git(repo, 'rev-parse', '--verify', 'HEAD')).trim();
      const home = fs.realpathSync(os.homedir());
      const rootDir = path.join(home, '.agent-chat', 'worktrees');
      fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
      if (fs.realpathSync(rootDir) !== rootDir) throw new RangeError('工作树目录不能包含链接');
      const folder = path.join(rootDir, 'AgentChat-task-' + randomUUID());
      await git(repo, 'worktree', 'add', '--detach', folder, base);
      store.db
        .prepare('INSERT INTO task_trees(task_id,repo,folder,base,allowed) VALUES (?,?,?,?,?)')
        .run(id, repo, folder, base, allowed);
      t = tree(store, id);
    }
    if (!t) return { tree: null };
    const names = t.allowed.split('\n');
    if (action === 'propose' && names.length > 1 && !body.filename)
      throw new RangeError('请选择写入的目标文件');
    const filename = String(body.filename || names[0]);
    if (!names.includes(filename)) throw new RangeError('文件不在任务范围');
    const { baseline } = target(t.folder, filename);
    let snap = await snapshot(t);
    let autoApplied = false;
    if (action === 'propose') {
      if (
        task.status !== 'in_progress' ||
        typeof body.content !== 'string' ||
        !body.content ||
        body.content.length > 32000 ||
        body.version !== snap.version
      )
        throw new RangeError('请刷新版本并提供 1～32000 字的完整文件内容');
      const content = body.content;
      const request = store.transaction(() => {
        const a = store.createApproval({
          roomId: task.roomId,
          memberId: task.assigneeMemberId,
          title: '写入隔离工作树 · ' + task.title,
          toolName: 'task.write',
          relativePath: filename,
          riskLevel: 'high',
          scopeSummary:
            '房主提交的任务草案，仅替换此文件。基准 ' + baseline + '\n' + t!.folder + '\n' + content,
        });
        store.db
          .prepare('INSERT INTO task_writes VALUES (?,?,?,?,?,NULL)')
          .run(a.id, id, filename, content, baseline);
        return a;
      });
      if (store.getMember(task.assigneeMemberId)?.autoApprove?.includes('task.write')) {
        const result = commitWrite(store, request.id, '成员预授权 · 隔离工作树', id);
        if (!result?.ok) throw new RangeError(result?.error || '自动写入失败，请核对审批记录');
        autoApplied = true;
        t = tree(store, id)!;
        snap = await snapshot(t);
      }
    }
    if (action === 'verify' || action === 'test') {
      store.db.prepare('UPDATE task_trees SET verified=NULL,report=NULL WHERE task_id=?').run(id);
      if (!snap.diff) throw new RangeError('需要实际文件变更');
      await git(t.folder, 'diff', '--check', 'HEAD', '--');
      let report = 'git diff --check 通过';
      for (const name of names) {
        const { file } = target(t.folder, name);
        if (!fs.existsSync(file) || !/\.[cm]?js$/i.test(file)) continue;
        try {
          await promisify(execFile)(process.execPath, ['--check', file], {
            windowsHide: true,
            timeout: 10000,
          });
        } catch {
          throw new RangeError('Node 语法检查未通过');
        }
        report += ' · node --check 通过';
      }
      if (action === 'test') {
        const suite = String(body.suite || '');
        if (
          body.confirmed !== true ||
          body.version !== snap.version ||
          !/\.(test|spec)\.[cm]?js$/i.test(suite)
        )
          throw new RangeError('需确认当前版本和相对测试文件路径');
        const testFile = target(t.folder, suite);
        if (testFile.baseline === 'empty') throw new RangeError('找不到测试文件');
        const output = await runTaskTests(t.folder, testFile.file);
        report += '\nnode --test ' + suite + ' · 退出码 0\n' + output;
      }
      if ((await snapshot(t)).version !== snap.version) throw new RangeError('验证中补丁已变化');
      store.db
        .prepare('UPDATE task_trees SET verified=?,report=? WHERE task_id=?')
        .run(snap.version, report, id);
      t = tree(store, id)!;
    }
    if (
      action === 'review' &&
      (task.status !== 'in_review' ||
        body.confirmed !== true ||
        !t.verified ||
        body.version !== snap.version ||
        snap.version !== t.verified ||
        snap.diff.length > 2800 ||
        task.assigneeMemberId === task.reviewerMemberId)
    )
      throw new RangeError('需进入复核阶段并确认当前版本，自动送审仅支持 2800 字以内的补丁');
    if(action==='premerge'){
      if(task.status!=='done'||!task.reviewNote.trim()||body.version!==snap.version||!task.evidence.includes(snap.version))
        throw new RangeError('请先完成当前补丁的测试与独立复核');
      await mergeChecks(t,snap.version);
    }
    const receipt = store.db
      .prepare('SELECT receipt FROM task_writes WHERE task_id=? ORDER BY rowid DESC LIMIT 1')
      .get(id);
    return {
      autoApplied,
      tree: { ...t, ...snap, receipt: receipt?.receipt, valid: t.verified === snap.version },
    };
  } finally {
    busy.delete(id);
  }
}

export function applyWrite(store: RoomStore, id: string, note?: string) {
  return commitWrite(store, id, note);
}

function commitWrite(store: RoomStore, id: string, note?: string, lockedTask?: string) {
  const w = store.db.prepare('SELECT * FROM task_writes WHERE approval_id=?').get(id);
  if (!w) return;
  const key = String(w.task_id),
    t = tree(store, key);
  const task=store.getTask(key);
  const member=task && store.getMember(task.assigneeMemberId);
  if (
    !task || !member || member.leftAt || member.paused || store.getRoom(task.roomId)?.status!=='active' ||
    (lockedTask && !member.autoApprove?.includes('task.write')) ||
    !t ||
    (busy.has(key) && lockedTask !== key) ||
    !t.allowed.split('\n').includes(String(w.filename)) ||
    store.getTask(key)?.status !== 'in_progress'
  )
    throw new RangeError('工作树不可写');
  const { file, baseline } = target(t.folder, String(w.filename));
  if (baseline !== w.baseline) throw new RangeError('文件已变化，请拒绝旧请求并重新提交');
  const tmp = path.join(t.folder, 'ac-' + randomUUID());
  const receipt = '已写入 ' + w.filename + ' · ' + hash(String(w.content)).slice(0, 12);
  let staged = false,
    renamed = false;
  try {
    return store.transaction(() => {
      const out = store.resolveApproval(id, 'allowed', lockedTask ? 'policy' : 'owner', note);
      if (!out.ok) return out;
      fs.writeFileSync(tmp, String(w.content), { flag: 'wx' });
      staged = true;
      if (target(t.folder, String(w.filename)).baseline !== baseline) throw Error('baseline changed');
      store.db.prepare('UPDATE task_writes SET receipt=? WHERE approval_id=?').run(receipt, id);
      store.db.prepare('UPDATE task_trees SET verified=NULL,report=NULL WHERE task_id=?').run(key);
      fs.renameSync(tmp, file);
      renamed = true;
      return { ok: true, receipt, error: undefined };
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code || 'IO';
    const reason = renamed
      ? '文件已替换，数据库提交异常，请先人工核对，勿重试'
      : '写入失败，审批未生效，请核对后重试';
    const failure = reason + ' · ' + code;
    store.db.prepare('UPDATE task_writes SET receipt=? WHERE approval_id=?').run(failure, id);
    return { ok: false, error: failure, receipt: failure };
  } finally {
    if (staged && !renamed) fs.rmSync(tmp, { force: true });
  }
}

export async function checkReview(store: RoomStore, id: string, status: string, note: string) {
  const t = tree(store, id);
  if (!t || !['in_review', 'done'].includes(status)) return;
  const task = store.getTask(id)!;
  if (task.assigneeMemberId === task.reviewerMemberId || store.getMember(task.reviewerMemberId)?.leftAt)
    throw new RangeError('需要有效的独立复核成员');
  if (status === 'done' && !task.evidence.includes(t.verified || 'invalid'))
    throw new RangeError('送审版本已失效，需退回后重新提交复核');
  if (status === 'done' && !note.trim()) throw new RangeError('请填写复核意见');
  const snap = await snapshot(t);
  if (!t.verified || t.verified !== snap.version || t.verified !== tree(store, id)?.verified)
    throw new RangeError('此补丁尚未通过验证，或验证后发生变更');
  if(status==='done') await mergeChecks(t,snap.version);
  return t.report + ' · ' + snap.version;
}

async function mergeChecks(t:Tree,version:string) {
  if(!t.report?.includes('\nnode --test ') || t.verified!==version)
    throw new RangeError('当前版本需运行本地测试并通过');
  if((await git(t.repo,'rev-parse','HEAD')).trim()!==t.base)
    throw new RangeError('原仓库 HEAD 与工作树基准不符，需重新整合并验证');
  if((await git(t.repo,'status','--porcelain','--ignored','--untracked-files=all','--',...t.allowed)).trim())
    throw new RangeError('原仓库目标文件已有修改，不可覆盖');
  if((await snapshot(t)).version!==version) throw new RangeError('核对时补丁已变化');
}

// Git refuses dirty trees. Also exclude ignored files and detached commits
// before presenting a worktree as removable. Never use --force.
export async function finishedTree(store: RoomStore, id: string, remove = false) {
  if (busy.has(id) || store.getTask(id)?.status !== 'done') return;
  const t = tree(store, id);
  if (!t) return;
  busy.add(id);
  try {
    const parent = path.join(fs.realpathSync(os.homedir()), '.agent-chat', 'worktrees');
    if (
      path.dirname(t.folder) !== parent ||
      !/^AgentChat-task-[a-f0-9-]{36}$/.test(path.basename(t.folder)) ||
      fs.realpathSync(t.folder) !== t.folder ||
      !fs.lstatSync(path.join(t.folder, '.git')).isFile()
    )
      return;
    if (
      (await git(t.folder, 'rev-parse', 'HEAD')).trim() !== t.base ||
      (await git(t.folder, 'status', '--porcelain', '--ignored', '--untracked-files=all')).trim()
    )
      return;
    const prefix=t.folder+path.sep;
    if(store.db.prepare('SELECT 1 FROM message_files WHERE native=1 AND substr(path,1,length(?))=? COLLATE NOCASE').get(prefix,prefix))return;
    if (remove) {
      await git(t.repo, 'worktree', 'remove', '--', t.folder);
      store.db.prepare('DELETE FROM task_trees WHERE task_id=? AND folder=?').run(id, t.folder);
    }
    return t.folder;
  } finally {
    busy.delete(id);
  }
}

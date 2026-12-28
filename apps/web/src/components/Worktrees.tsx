import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { RoomMemberRecord } from '@agent-chat/shared';
import { apiFetch } from '../api';
import { DeskGroup } from './DeskGroup';
import { Icon } from './Icon';

type Summary = {
  id: string;
  repo: string;
  folder: string;
  base: string;
  memberName: string;
  archived: number;
};
type Tree = Omit<Summary, 'memberName'> & {
  member_id: string;
  allowed: string;
  diff: string;
  version: string;
  valid: boolean;
  report?: string;
  receipt?: string;
};
type Props = {
  members: RoomMemberRecord[];
  folders: string[];
  changed: () => void;
};

export function Worktrees({roomId, refresh, ...props}: Props & {
  roomId: string;
  refresh: number;
}) {
  const url = '/v1/rooms/' + encodeURIComponent(roomId) + '/worktrees';
  const [items, setItems] = useState<Summary[]>([]);
  const [selected, select] = useState<Summary | 'new'>();
  const [error, fail] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    apiFetch<{items: Summary[]}>(url, {signal:controller.signal})
      .then(result => {
        if (controller.signal.aborted) return;
        setItems(result.items);
        fail('');
      })
      .catch(e => {if (!controller.signal.aborted) fail(e.message)});
    return () => controller.abort();
  }, [url,refresh]);
  return <DeskGroup title="隔离工作树" count={items.length}>
    <button className="new-worktree" onClick={() => select('new')}><Icon name="plus"/>新建工作树</button>
    {error && <p role="alert">{error}</p>}
    {items.map(item => <button key={item.id} className="worktree-item" title={item.folder}
      onClick={() => select(item)}>
      {item.repo.split(/[\\/]/).pop()} · {item.memberName}
      <small>{item.archived ? '已归档 · ' : ''}{item.base.slice(0,8)} / {item.id.slice(-8)}</small>
    </button>)}
    {selected && createPortal(<WorktreeDialog {...props} url={url}
      item={selected==='new' ? undefined : selected} close={() => select(undefined)}/>,document.body)}
  </DeskGroup>;
}

function WorktreeDialog({item,url,members,folders,close,changed}: Props & {
  item?: Summary; url: string; close: () => void;
}) {
  const available = members.filter(m => !m.leftAt && !m.paused);
  const [memberId, choose] = useState(available[0]?.memberId ?? '');
  const [repo, setRepo] = useState(folders[0] ?? '');
  const [allowed, setAllowed] = useState('');
  const [tree, setTree] = useState<Tree>();
  const [filename, selectFile] = useState('');
  const [content, edit] = useState('');
  const [suite, test] = useState('');
  const [reviewerId, reviewer] = useState('');
  const [busy, lock] = useState(false);
  const [message, notify] = useState('');
  const [error, fail] = useState('');
  const id = tree?.id ?? item?.id;
  const archived = tree?.archived ?? item?.archived;
  const reviewers = available.filter(m => m.memberId !== tree?.member_id && !m.isManager && !m.canWrite);

  async function run(action: string) {
    if (action === 'test' && !confirm('将在本机以当前用户权限运行此测试文件及其依赖，没有沙箱。仅运行你信任的代码。\nnode --test ' + suite)) return;
    if (action === 'review' && !confirm('将当前差异发给所选成员复核，消耗 1 次群发言额度。继续？')) return;
    lock(true);
    fail('');
    notify('');
    try {
      const result = await apiFetch<{tree: Tree | null; autoApplied?:boolean}>(url, {
        method:'POST',
        body:JSON.stringify({action,id,memberId,repo,allowed:allowed.trim(),filename:filename || tree?.allowed.split('\n')[0],
          version:tree?.version,confirmed:true,suite,reviewerId,content:action==='propose' ? content : undefined}),
      });
      if (action !== 'read') changed();
      if (!result.tree) return close();
      setTree(result.tree);
      if (action==='propose') notify(result.autoApplied ? '已按成员预授权写入隔离工作树' : '已提交审批，批准后请刷新差异');
      if (action==='review') notify('已发送补丁，请回群查看回复');
      if (action==='premerge') notify('合并前检查通过，原仓库保持不变');
    } catch (e) {
      fail((e as Error).message);
      if (action === 'verify' || action === 'test') setTree(old => old && {...old,valid:false});
    } finally { lock(false) }
  }
  useEffect(() => {if (item) void run('read')}, [item]);
  return <div className="modal-backdrop" onClick={() => !busy && close()}>
    <section className="modal-box worktree-panel" role="dialog" aria-label="隔离工作树" aria-modal="true"
      onClick={e => e.stopPropagation()}>
      <button className="worktree-close" disabled={busy} onClick={close}>关闭</button>
      <h2>{id ? '隔离工作树' : '新建隔离工作树'}</h2>
      {!id ? <>
        <p>从可信仓库的 HEAD 创建独立副本。原会话的默认工作目录保持不变。</p>
        <label className="field">关联成员
          <select value={memberId} onChange={e => choose(e.target.value)}>
            {!available.length && <option value="">请先邀请或启用群成员</option>}
            {available.map(m => <option key={m.memberId} value={m.memberId}>{m.displayName}</option>)}
          </select>
        </label>
        <label className="field">Git 仓库根目录
          {folders.length ? <select value={repo} onChange={e => setRepo(e.target.value)}>
            {folders.map(path => <option key={path}>{path}</option>)}
          </select> : <input placeholder="本机 Git 仓库绝对路径" value={repo} onChange={e => setRepo(e.target.value)}/>}
        </label>
        <label className="field">允许写入的文件
          <textarea rows={4} placeholder="每行一个相对路径，最多 16 个，如 src/main.ts" value={allowed}
            onChange={e => setAllowed(e.target.value)}/>
        </label>
        <div className="modal-actions">
          <button className="btn-primary" disabled={busy || !repo || !allowed.trim() || !memberId} onClick={() => run('create')}>创建工作树</button>
        </div>
      </> : <>
        <p>{item?.memberName ?? members.find(m => m.memberId===tree?.member_id)?.displayName} · 基准 {(tree ?? item)!.base.slice(0,10)}</p>
        <label className="field">工作树路径
          <input readOnly value={(tree ?? item)!.folder} onFocus={e => e.target.select()}/>
        </label>
        <div className="worktree-actions">
          <button className="btn-outline" disabled={busy} onClick={() => run('read')}>刷新差异</button>
          <button className="btn-outline" disabled={busy} onClick={() => run(archived ? 'restore' : 'archive')}>{archived ? '恢复工作树' : '归档工作树'}</button>
        </div>
        {tree && <>
          <p>{tree.receipt}</p>
          <pre>{tree.diff || '暂无差异'}</pre>
          {!archived && <>
            <label className="field">目标文件
              <select disabled={busy} value={filename || tree.allowed.split('\n')[0]} onChange={e => {selectFile(e.target.value); edit('')}}>
                {tree.allowed.split('\n').map(n => <option key={n}>{n}</option>)}
              </select>
            </label>
            <label className="field">替换后的完整内容
              <textarea rows={4} value={content} onChange={e => edit(e.target.value)}/>
            </label>
            <p>按关联成员的权限审批，只写入工作树。</p>
            <div className="worktree-actions">
              <button className="btn-primary" disabled={busy || !content} onClick={() => run('propose')}>提交写入</button>
              <button className="btn-outline" disabled={busy || !tree.diff} onClick={() => run('verify')}>验证补丁</button>
            </div>
            <label className="field">本地测试文件
              <input placeholder="例如 tests/main.test.js" value={suite} onChange={e => test(e.target.value)}/>
            </label>
            <div className="worktree-actions">
              <button className="btn-outline" disabled={busy || !suite || !tree.diff} onClick={() => run('test')}>运行本地测试</button>
              <button className="btn-outline" disabled={busy || !tree.valid} onClick={() => run('premerge')}>合并前检查</button>
            </div>
            <p>{tree.valid ? tree.report : '合并前检查需要当前版本通过本地测试。'}</p>
            {!!reviewers.length && <>
              <label className="field">补丁复核（可选）
                <select value={reviewerId} onChange={e => reviewer(e.target.value)}>
                  <option value="">选择其他成员</option>
                  {reviewers.map(m => <option key={m.memberId} value={m.memberId}>{m.displayName}</option>)}
                </select>
              </label>
              <button className="btn-outline" disabled={busy || !tree.valid || !reviewerId} onClick={() => run('review')}>发送补丁复核</button>
            </>}
          </>}
        </>}
      </>}
      {message && <p role="status">{message}</p>}
      {error && <div role="alert" className="error-banner">{error}</div>}
    </section>
  </div>;
}

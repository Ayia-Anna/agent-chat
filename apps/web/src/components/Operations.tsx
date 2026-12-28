import { useEffect, useState } from 'react';
import { api, apiFetch } from '../api';

type Status = {
  journal?: { history: string; members: string; folder: string };
  history?: { id: string; seq: number }[];
  issues: {
    id: string;
    seq: number;
    name: string;
    state: string;
    question: string;
    reason?: string;
    candidate?: string;
  }[];
  round?: { id: string; seq: number; deadline: string; status: string };
  seats: { id: string; name: string; tail: string; seq?: number; state?: string; text?: string }[];
};
const labels: Record<string, string> = {
  failed: '失败',
  pending: '待处理',
  queued_not_woken: '等待唤醒',
  ambiguous: '待核对',
  unknown_submit: '提交未知',
  published: '已回答',
  waiting_approval: '待审批',
  cancelled: '已取消',
  running: '运行中',
  accepted: '已受理',
  candidate: '候选回复',
};
export function Operations({
  room,
  refresh,
  changed,
}: {
  room: string;
  refresh: number;
  changed: () => void;
}) {
  const [data, set] = useState<Status>();
  const [error, report] = useState('');
  const [open, show] = useState(false);
  const [notes, edit] = useState('');
  const [skip, exclude] = useState<string[]>([]);
  const [selectedRound, selectRound] = useState('');
  const url =
    '/v1/rooms/' +
    room +
    '/operations' +
    (selectedRound ? '?round=' + encodeURIComponent(selectedRound) : '');
  useEffect(() => {
    let alive = true;
    const load = () =>
      apiFetch<Status>(url)
        .then((r) => {
          if (alive) set(r);
        })
        .catch((e) => {
          if (alive) report(e.message);
        });
    void load();
    const timer = open ? setInterval(load, 10000) : undefined;
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [url, refresh, open]);
  useEffect(() => {
    exclude([]);
    edit('');
  }, [data?.round?.id]);
  async function act(fn: () => Promise<unknown>) {
    try {
      report('');
      await fn();
      changed();
      set(await apiFetch<Status>(url));
    } catch (e) {
      report((e as Error).message);
    }
  }
  const answers = data?.seats.filter((m) => m.seq) ?? [];
  const selected = answers.filter((m) => !skip.includes(m.id));
  const missing = data?.seats.filter((m) => !m.seq).map((m) => m.name + ' / ' + m.tail) ?? [];
  const round = data?.round;
  return (
    <div className="ops">
      <button onClick={() => show(!open)} aria-expanded={open}>
        讨论与恢复{' '}
        <span>
          {data?.issues.length
            ? data.issues.length + ' 待核对'
            : round
              ? answers.length + ' / ' + data?.seats.length + ' 已回答'
              : '查看'}{' '}
          {open ? '−' : '+'}
        </span>
      </button>
      {open && (
        <section>
          <DispatchLimits room={room} refresh={refresh}/>
          <PendingInvites room={room} refresh={refresh} changed={changed}/>
          {data?.journal && (
            <details className="journal-files">
              <summary>本群记录与成员文件</summary>
              {(
                [
                  ['聊天记录', data.journal.history],
                  ['成员清单', data.journal.members],
                ] as const
              ).map(([label, file]) => (
                <label key={label}>
                  {label}
                  <input
                    aria-label={label + '路径'}
                    readOnly
                    value={file}
                    title={file}
                    onFocus={(e) => e.currentTarget.select()}
                  />
                </label>
              ))}
              <small>
                点击选中路径，Ctrl+C
                复制。聊天文件仅含当前成员共同可读的消息。允许读取材料的成员可按需查阅本群成员的原生对话。
              </small>
            </details>
          )}
          {error && <p role="alert">{error}</p>}
          {(data?.history?.length ?? 0) > 1 && (
            <select
              aria-label="查看讨论轮次"
              value={selectedRound}
              onChange={(e) => selectRound(e.target.value)}
            >
              <option value="">跟随最新讨论</option>
              {data?.history?.map((r) => (
                <option key={r.id} value={r.id}>
                  问题 #{r.seq}
                </option>
              ))}
            </select>
          )}
          {round && (
            <>
              <strong>
                问题 #{round.seq} ·{' '}
                {round.status === 'repeated'
                  ? '连续重复，已停止'
                  : round.status === 'incomplete'
                    ? '已结束 · 部分未答'
                    : missing.length === 0
                      ? '已收齐'
                      : Date.parse(round.deadline) <= Date.now()
                        ? '已到期'
                        : '截止 ' + new Date(round.deadline).toLocaleTimeString()}
              </strong>
              {data.seats.map((m, i) => (
                <label key={i}>
                  {m.seq && (
                    <input
                      type="checkbox"
                      checked={!skip.includes(m.id)}
                      onChange={() =>
                        exclude(skip.includes(m.id) ? skip.filter((k) => k !== m.id) : [...skip, m.id])
                      }
                    />
                  )}
                  {m.name} / {m.tail} ·{' '}
                  {labels[m.state || ''] ||
                    (['incomplete', 'repeated'].includes(round.status) ||
                    Date.parse(round.deadline) <= Date.now()
                      ? '未轮到'
                      : '待轮转')}
                  {m.seq && (
                    <p>
                      #{m.seq} {m.text?.slice(0, 120)}
                    </p>
                  )}
                </label>
              ))}
              <textarea
                placeholder="结论、分歧或待验证事项"
                value={notes}
                onChange={(e) => edit(e.target.value)}
              />
              <button
                className="btn-outline"
                disabled={!selected.length}
                onClick={() =>
                  act(async () => {
                    await api.createConclusion({
                      roomId: room,
                      title: '讨论纪要 · #' + round.seq,
                      summary: notes.trim() || selected.map((m) => m.name + ' · ' + m.text).join('\n'),
                      sourceMessageIds: selected.map((m) => m.id),
                      sourceSeqs: selected.map((m) => m.seq!),
                      openQuestions: missing.length ? ['未回答 · ' + missing.join('、')] : [],
                    });
                    edit('');
                    show(false);
                  })
                }
              >
                记录所选结论 · {selected.length}
              </button>
            </>
          )}
          {!data?.issues.length && <p>暂无待核对投递</p>}
          {data?.issues.map((d) => (
            <article key={d.id}>
              <strong>
                #{d.seq} {d.name} · {labels[d.state]}
              </strong>
              <p>{d.question.slice(0, 100)}</p>
              <p>{d.reason === 'topic_expired' ? '主题已到期' : d.reason}</p>
              {d.candidate && <pre>{d.candidate}</pre>}
              {['close', ...(d.candidate ? ['adopt'] : [])].map((action) => (
                <button
                  key={action}
                  onClick={() => {
                    if (
                      confirm(
                        action === 'close'
                          ? '结束本地等待？原窗口可能仍在运行。'
                          : '以房主身份收录文字，沿用原受众，不再派单？',
                      )
                    )
                      void act(() =>
                        apiFetch(url, { method: 'POST', body: JSON.stringify({ id: d.id, action }) }),
                      );
                  }}
                >
                  {action === 'close' ? '结束等待' : '收录文本'}
                </button>
              ))}
            </article>
          ))}
        </section>
      )}
    </div>
  );
}

type Tree = {
  folder: string;
  allowed: string;
  base: string;
  diff: string;
  version: string;
  valid: boolean;
  report: string;
  receipt: string;
};
export function TaskTree({
  id,
  status,
  refresh,
  changed,
}: {
  id: string;
  status: string;
  refresh: number;
  changed: () => void;
}) {
  const [tree, set] = useState<Tree | null>(null);
  const [filename, selectFile] = useState('');
  const [suite, test] = useState('');
  const [repo, root] = useState(''),
    [allowed, path] = useState(''),
    [content, edit] = useState('');
  const [message, notify] = useState(''),
    [busy, lock] = useState(false);
  async function run(action: string) {
    if (
      action === 'create' &&
      !confirm('仅选择可信 Git 仓库。将从 HEAD 在用户目录创建独立工作树，保留供核查。')
    )
      return;
    if (
      action === 'test' &&
      !confirm(
        '将在本机以当前用户权限运行此测试文件及其依赖，没有沙箱。仅运行你信任的代码。\nnode --test ' + suite,
      )
    )
      return;
    if (
      action === 'review' &&
      !confirm('将当前补丁及允许的引用发给任务复核人，可能调用真实模型并消耗 1 次额度。继续？')
    )
      return;
    lock(true);
    try {
      const result = await apiFetch<{ tree: Tree | null; autoApplied?: boolean }>(
        '/v1/tasks/' + id + '/tree',
        {
          method: 'POST',
          body: JSON.stringify({
            action,
            repo,
            allowed: allowed.trim(),
            filename: filename || tree?.allowed.split('\n')[0],
            suite,
            version: tree?.version,
            confirmed: ['create', 'test', 'review'].includes(action),
            content: action === 'propose' ? content : undefined,
          }),
        },
      );
      set(result.tree);
      if (action === 'propose') {
        notify(result.autoApplied ? '已按成员预授权写入隔离工作树' : '已提交审批中心，批准后再刷新差异');
        changed();
      } else if (action === 'review') {
        notify('已提交给复核人，请回群查看回复');
        changed();
      } else if(action==='premerge')notify('合并前检查通过，未改动原仓库。版本 '+result.tree?.version.slice(0,12));
      else if (action !== 'read') notify('');
    } catch (e) {
      if (action === 'verify' || action === 'test') set((old) => old && { ...old, valid: false });
      notify((e as Error).message);
    } finally {
      lock(false);
    }
  }
  useEffect(() => {
    if (!busy) void run('read');
  }, [id, refresh]);
  if (status === 'todo') return <p>开始任务后可创建 Git 工作树。</p>;
  return (
    <details className="task-tree">
      <summary>隔离工作树 · {tree?.valid ? '已验证' : tree ? '待验证' : '配置'}</summary>
      {message && <p>{message}</p>}
      {!tree ? (
        <>
          <input
            placeholder="可信 Git 根目录（绝对路径）"
            value={repo}
            onChange={(e) => root(e.target.value)}
          />
          <textarea
            rows={3}
            placeholder="允许写入的相对路径，每行一个，最多 16 个"
            value={allowed}
            onChange={(e) => path(e.target.value)}
          />
          <button
            disabled={busy || !repo || !allowed || status !== 'in_progress'}
            onClick={() => run('create')}
          >
            创建工作树
          </button>
        </>
      ) : (
        <>
          <p>
            {tree.folder} · {tree.base.slice(0, 10)}
          </p>
          <p>{tree.receipt}</p>
          <pre>{tree.diff || '暂无差异'}</pre>
          {status === 'in_progress' && (
            <>
              <select
                aria-label="目标文件"
                disabled={busy}
                value={filename || tree.allowed.split('\n')[0]}
                onChange={(e) => {
                  selectFile(e.target.value);
                  edit('');
                }}
              >
                {tree.allowed.split('\n').map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
              <textarea
                placeholder="拟替换的完整文件内容"
                value={content}
                onChange={(e) => edit(e.target.value)}
              />
              <button disabled={busy || !content} onClick={() => run('propose')}>
                提交写入
              </button>
              <p>若负责人已获预授权，提交后立即写入隔离工作树。</p>
            </>
          )}
          <button disabled={busy} onClick={() => run('read')}>
            刷新差异
          </button>
          <button disabled={busy || !tree.diff} onClick={() => run('verify')}>
            验证补丁
          </button>
          {status === 'in_progress' && (
            <>
              <input
                placeholder="完成前必填 · 可信测试文件，如 tests/main.test.js"
                value={suite}
                onChange={(e) => test(e.target.value)}
              />
              <button disabled={busy || !suite || !tree.diff} onClick={() => run('test')}>
                运行本地测试
              </button>
            </>
          )}
          {status === 'in_review' && (
            <button disabled={busy || !tree.valid} onClick={() => run('review')}>
              向复核人发送补丁
            </button>
          )}
          {status==='done'&&<button disabled={busy||!tree.valid} onClick={()=>run('premerge')}>合并前检查</button>}
          <p>{tree.valid ? tree.report : '提交复核前请验证当前版本'}</p>
        </>
      )}
    </details>
  );
}

type Pending={id:string;product:string;time:string;stage:string;tail:string|null;revision:string};
function PendingInvites({room,refresh,changed}:{room:string;refresh:number;changed:()=>void}){
  const [items,set]=useState<Pending[]>([]);
  const [error,report]=useState('');
  const [busy,lock]=useState(false);
  const url='/v1/rooms/'+encodeURIComponent(room)+'/invites';
  useEffect(()=>{
    if(busy)return;
    let alive=true;
    const load=()=>apiFetch<{items:Pending[]}>(url).then(r=>{if(alive)set(r.items)})
      .catch(e=>{if(alive)report(e.message)});
    void load();
    const timer=setInterval(load,10000);
    return ()=>{alive=false;clearInterval(timer)};
  },[refresh,url,busy]);
  async function act(id:string,action:'resume'|'abandon'){
    if(action==='abandon'&&!confirm('放弃此次邀请？原生对话会保留，之后仍可从成员库邀请。'))return;
    lock(true);report('');
    try{
      set((await apiFetch<{items:Pending[]}>(url,{method:'POST',body:JSON.stringify({id,action})})).items);
      changed();
    }catch(e){report((e as Error).message)}finally{lock(false)}
  }
  const phases:Record<string,string>={busy:'进行中',prepared:'已准备',created:'待绑定',unconfirmed:'结果未知'};
  if(!items.length&&!error)return null;
  return <div className="pending-invites">
    <strong>未完成邀请 · {items.length}</strong>
    {items.map(item=><div key={item.id}>
      <p>{item.product} {item.tail||'无回执'} · {phases[item.stage]} · v{item.revision}</p>
      <small>{new Date(item.time).toLocaleString()}</small>
      <div>
        <button disabled={busy||!item.tail||item.stage==='busy'} onClick={()=>act(item.id,'resume')}>核对并入群</button>
        <button disabled={busy||item.stage==='busy'} onClick={()=>act(item.id,'abandon')}>放弃邀请</button>
      </div>
    </div>)}
    {error&&<p role="alert">{error}</p>}
  </div>;
}
function DispatchLimits({room,refresh}:{room:string;refresh:number}){
  type Data={limits:{product:string;used:number;ceiling:number|null}[]};
  const [rows,set]=useState<Data['limits']>([]);
  const [error,report]=useState('');
  const url='/v1/rooms/'+encodeURIComponent(room)+'/dispatch';
  useEffect(()=>{
    let alive=true;
    apiFetch<Data>(url).then(r=>{if(alive)set(r.limits)}).catch(e=>{if(alive)report(e.message)});
    return ()=>{alive=false};
  },[url,refresh]);
  if(!rows.length&&!error)return null;
  return <details className="dispatch-limits">
    <summary>管理员派单额度</summary>
    <p>按目标 Agent 累计，每席一次。留空仅受群总额度限制，设为 0 暂停新派单。</p>
    {rows.map(r=><form key={r.product+String(r.ceiling)} onSubmit={async e=>{
      e.preventDefault();
      const raw=new FormData(e.currentTarget).get('cap');
      try{
        const result=await apiFetch<Data>(url,{method:'PATCH',body:JSON.stringify({
          product:r.product,ceiling:raw===''?null:Number(raw),
        })});
        set(result.limits);report('');
      }catch(e){report((e as Error).message)}
    }}>
      <span>{r.product} · 已用 {r.used}</span>
      <input name="cap" aria-label={r.product+' 派单上限'} type="number" min="0" defaultValue={r.ceiling??''} placeholder="上限"/>
      <button>保存</button>
    </form>)}
    {error&&<p role="alert">{error}</p>}
  </details>;
}
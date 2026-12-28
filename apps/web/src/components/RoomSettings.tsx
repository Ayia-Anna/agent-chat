import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api';
import { PRODUCT_LABELS } from './chatLabels';

type Limit = { product: string; used: number; ceiling: number | null };
type Settings = { limits: Limit[]; journal?: { history: string; members: string } };

export function RoomSettings({room, refresh}: {room:string; refresh:number}) {
  const [data, set] = useState<Settings>();
  const [loadError, fail] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const ready = !!data;
  useEffect(() => {
    if (ready) panel.current?.closest('.desk-group')?.scrollIntoView({block:'nearest'});
  }, [ready]);
  const [error, report] = useState('');
  const [saving, save] = useState('');
  const [saved, confirmSaved] = useState('');
  const url = '/v1/rooms/'+encodeURIComponent(room)+'/dispatch';
  useEffect(() => {
    if (saving) return;
    const controller = new AbortController();
    apiFetch<Settings>(url,{signal:controller.signal})
      .then(result => {
        if (controller.signal.aborted) return;
        set(result);
        fail('');
      })
      .catch(e => {if (!controller.signal.aborted) fail(e.message)});
    return () => controller.abort();
  },[url,refresh,saving]);

  async function update(product:string, value:string) {
    save(product);
    report('');
    try {
      const result = await apiFetch<Settings>(url, {method:'PATCH',
        body:JSON.stringify({product,ceiling:value === '' ? null : Number(value)})});
      set(result);
      confirmSaved(product);
    } catch(e) {
      report((e as Error).message);
    } finally {save('')}
  }

  return <div className="room-settings" ref={panel}>
    {(loadError || error) && <p role="alert">{loadError || error}</p>}
    {!data && !loadError && <p>正在读取群聊设置…</p>}
    {data && <div className="dispatch-limits">
      <strong>管理员派单额度</strong>
      {!data.limits.length ? <p>邀请成员后可以按 Agent 设置派单上限。</p> : <>
        <p>按 Agent 累计，每位接单成员计 1 次。留空共用群额度，填 0 暂停派单。你直接 @ 成员不受此上限影响。</p>
        {data.limits.map(r => {
          const name = PRODUCT_LABELS[r.product] ?? r.product;
          return <form key={r.product + ':' + r.ceiling} onSubmit={e => {
            e.preventDefault();
            void update(r.product,String(new FormData(e.currentTarget).get('cap')));
          }}>
            <label htmlFor={'cap-'+r.product}>{name}<small>已用 {r.used} 次</small></label>
            <input type="number" name="cap" id={'cap-'+r.product} aria-label={name+' 派单上限'}
              min="0" step="1" defaultValue={r.ceiling ?? ''} placeholder="不限" disabled={!!saving}
              onChange={() => confirmSaved('')}/>
            <button disabled={!!saving} aria-label={'保存 '+name+' 派单上限'}>
              {saving === r.product ? '保存中' : saved === r.product ? '已保存' : '保存'}
            </button>
          </form>;
        })}
      </>}
    </div>}
    {data?.journal && <div className="journal-files">
      <strong>本群文件</strong>
      <FilePath label="聊天记录" path={data.journal.history}/>
      <FilePath label="成员清单" path={data.journal.members}/>
      <p>聊天记录只包含当前成员共同可见的消息。</p>
    </div>}
  </div>;
}

function FilePath({label,path}:{label:string;path:string}) {
  const input = useRef<HTMLInputElement>(null);
  const [status, set] = useState('');
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => set(''), 2400);
    return () => clearTimeout(timer);
  }, [status]);
  async function copy() {
    try { await navigator.clipboard.writeText(path); set('已复制') }
    catch { input.current?.select(); set('按 Ctrl+C') }
  }
  return <div className="room-path">
    <label>{label}<input aria-label={label+'路径'} readOnly ref={input} value={path}
      title={path} onFocus={e => e.currentTarget.select()}/></label>
    <button aria-label={'复制'+label+'路径'} onClick={copy}>{status || '复制路径'}</button>
  </div>;
}

import { useEffect, useState } from 'react';
import { apiFetch } from '../api';
import { PRODUCT_LABELS } from './chatLabels';
import { DeskGroup } from './DeskGroup';

type Pending={id:string;product:string;time:string;stage:string;tail:string|null;revision:string};
export function PendingInvites({room,refresh,changed}:{room:string;refresh:number;changed:()=>void}){
  const [items,set]=useState<Pending[]>([]);
  const [error,report]=useState('');
  const [loadError,fail]=useState('');
  const [busy,lock]=useState(false);
  const url='/v1/rooms/'+encodeURIComponent(room)+'/invites';
  useEffect(()=>{
    if(busy)return;
    let alive=true;
    const load=()=>apiFetch<{items:Pending[]}>(url).then(r=>{if(alive){set(r.items);fail('')}})
      .catch(e=>{if(alive)fail(e.message)});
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
  if(!items.length&&!error&&!loadError)return null;
  return <DeskGroup title="未完成邀请" count={items.length}>
    <div className="pending-invites">
    {items.map(item=><div key={item.id}>
      <p>{PRODUCT_LABELS[item.product] ?? item.product} {item.tail||'无回执'} · {phases[item.stage]} · v{item.revision}</p>
      <small>{new Date(item.time).toLocaleString()}</small>
      <div>
        <button disabled={busy||!item.tail||item.stage==='busy'} onClick={()=>act(item.id,'resume')}>核对并入群</button>
        <button disabled={busy||item.stage==='busy'} onClick={()=>act(item.id,'abandon')}>放弃邀请</button>
      </div>
    </div>)}
    {(loadError||error)&&<p role="alert">{loadError||error}</p>}
    </div>
  </DeskGroup>;
}

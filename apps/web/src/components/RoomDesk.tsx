import {useEffect, useRef, useState} from 'react';
import type {ApprovalRecord, RoomMemberRecord, RoomRecord} from '@agent-chat/shared';
import {api} from '../api';
import {DeskGroup} from './DeskGroup';
import {PendingInvites} from './PendingInvites';
import {RoomSettings} from './RoomSettings';
import {Worktrees} from './Worktrees';
import {Icon} from './Icon';

export function Budget({room,busy,add}:{room:RoomRecord;busy:boolean;add:(n:number)=>Promise<boolean>}) {
  const [open,toggle]=useState(false);
  const [qty,edit]=useState('6');
  const n=Number(qty);
  const valid=Number.isInteger(n)&&n>=1&&n<=20;
  const root=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!open)return;
    function outside(e:PointerEvent){if(!root.current?.contains(e.target as Node))toggle(false)}
    document.addEventListener('pointerdown',outside);
    return ()=>document.removeEventListener('pointerdown',outside);
  },[open]);
  return <div className="quota-box" ref={root} onKeyDown={e=>{if(e.key==='Escape')toggle(false)}}>
    <div className="quota-meter">
      <div className="room-budget">剩余发言额度<span><b>{room.budgetRemaining}</b> / {room.budgetTotal} 次</span></div>
      <div className="quota-track"><div style={{width:100*room.budgetRemaining/Math.max(room.budgetTotal,1)+'%'}}/></div>
    </div>
    <button className="quota-add" aria-expanded={open} onClick={()=>toggle(!open)}><Icon name="plus"/>增加额度</button>
    {open&&<form className="quota-menu" onSubmit={async e=>{
      e.preventDefault();
      if(valid&&!busy&&await add(n))toggle(false);
    }}>
      <strong>增加发言额度</strong>
      <div>{[1,3,6,10,20].map(k=><button type="button" key={k} aria-pressed={k===n} onClick={()=>edit(String(k))}>+{k}</button>)}</div>
      <label>自定义次数<input type="number" required min="1" max="20" value={qty} onChange={e=>edit(e.target.value)}/></label>
      <footer><span>{valid?'增加后剩余 '+(room.budgetRemaining+n)+' 次':'请输入 1–20 的整数'}</span>
        <button className="btn-primary" disabled={busy||!valid}>确认增加</button></footer>
    </form>}
  </div>;
}

export function Requests({items,refresh}:{items:ApprovalRecord[];refresh:()=>void}){
  const [saving,setSaving]=useState(false);
  const [error,fail]=useState('');
  async function decide(a:ApprovalRecord,allow:boolean){
    if(saving||!confirm([(allow?'允许一次':'拒绝')+'？',a.memberDisplayName,a.title,a.relativePath,a.scopeSummary].join('\n')))return;
    setSaving(true);fail('');
    try{await api.resolveApproval(a.id,allow?'allowed':'denied');refresh()}
    catch(e){fail(e instanceof Error?e.message:'审批操作失败')}
    finally{setSaving(false)}
  }
  return <div className="room-requests">
    {!items.length&&<p className="desk-empty">暂无待审批请求</p>}
    {items.map(a=><details key={a.id}>
      <summary>{a.title}<small>{a.memberDisplayName} · {a.memberSessionTail} · {{low:'低',medium:'中',high:'高'}[a.riskLevel]}风险</small></summary>
      <div>{a.toolName} · {a.relativePath}</div><pre>{a.scopeSummary}</pre>
      <div className="desk-choice"><button type="button" disabled={saving} onClick={()=>decide(a,false)}>拒绝</button>
        <button type="button" disabled={saving} onClick={()=>decide(a,true)}>允许一次</button></div>
    </details>)}
    {error&&<p role="alert">{error}</p>}
  </div>
}

type DeskProps={room:RoomRecord;members:RoomMemberRecord[];folders:string[];requests:ApprovalRecord[];refresh:number;changed:()=>void};
export function RoomDesk({room,members,folders,requests,refresh,changed}:DeskProps){
  return <>
    <PendingInvites room={room.id} refresh={refresh} changed={changed}/>
    <DeskGroup title="待审批" count={requests.length} initial>
      <Requests items={requests} refresh={changed}/>
    </DeskGroup>
    {room.mode==='live' && <Worktrees roomId={room.id} members={members} folders={folders}
      refresh={refresh} changed={changed}/>}
    <DeskGroup title="群聊设置">
      <RoomSettings room={room.id} refresh={refresh}/>
    </DeskGroup>
  </>;
}

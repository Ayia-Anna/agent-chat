import { Icon } from './Icon';
import { Avatar,type Anchor } from './MemberPanel';
import { useState,useEffect } from 'react';
import type { BindingRecord,RoomMemberRecord as Member } from '@agent-chat/shared';
import { api,type RoomWithMembers } from '../api';

type Mode='demo'|'live';
export function Projects({names,rooms,active,select,create,mode,refresh}:{
  names:string[];rooms:RoomWithMembers[];active:string;select:(id:string)=>void;
  create:(name:string)=>void;mode:Mode;refresh:()=>void
}){
  const [fold,setFold]=useState<string[]>([]);
  const [name,setName]=useState<string|null>(null);
  const [error,report]=useState('');
  const open=(p:string)=>setFold(prev=>prev.filter(n=>n!==p));
  useEffect(()=>{const room=rooms.find(r=>r.id===active);if(room)open(room.projectName)},[active]);
  return <>
    <header className="rail-head"><span>项目</span><button title="新增项目" onClick={()=>{setName('');report('')}}><Icon name="plus" size={20}/></button></header>
    {name!==null&&<form className="rail-form" onSubmit={async e=>{
      e.preventDefault();
      try{await api.createProject(name.trim(),mode);setName(null);refresh()}
      catch(e){report((e as Error).message)}
    }}>
      <input placeholder="项目名称" autoFocus maxLength={48} value={name} onChange={e=>setName(e.target.value)}/>
      {error&&<small>{error}</small>}
      <div><button type="button" onClick={()=>setName(null)}>取消</button>
      <button className="btn-primary" disabled={!name.trim()}>创建项目</button></div>
    </form>}
    {names.map(p=>{
      const items=rooms.filter(r=>r.projectName===p), expanded=!fold.includes(p);
      return <div className="folder" key={p}>
        <div><button aria-expanded={expanded} onClick={()=>expanded?setFold([...fold,p]):open(p)}>
          <Icon name={expanded?'down':'right'} size={15}/><strong>{p}</strong><small>{items.length}</small>
        </button><button title={'在'+p+'新建群聊'} onClick={()=>{open(p);create(p)}}><Icon name="plus"/></button></div>
        {expanded&&(items.length?items.map(r=><button key={r.id} className={'room-item'+(r.id===active?' active':'')} onClick={()=>select(r.id)}>
          <span><i className="hash">#</i>{r.name}</span><small className="idx">{r.messageCount}</small></button>):
          <button className="empty-group" onClick={()=>create(p)}><Icon name="plus" size={14}/>新建群聊</button>)}
      </div>
    })}
  </>
}

export function People({room,mode,members,targets,toggle,inspect,refresh,directory,children}:{
  children?:React.ReactNode;
  room:string;mode:Mode;members:Member[];targets:string[];toggle:(id:string)=>void;inspect:(m:Member,anchor:Anchor)=>void;refresh:()=>void;directory:()=>void
}){
  // Older bindings predate model metadata. Read each missing profile only once per room visit.
  const missing=members.filter(m=>mode==='live'&&!m.model&&(m.product==='codex'||m.product==='opencode'));
  const missingIds=missing.map(m=>m.memberId).join(',');
  useEffect(()=>{
    let alive=true;
    async function hydrate(){
      for(const seat of missing){
        if(!alive)return;
        try{await api.profile(seat)}catch{/* Explicit retry and details are in the settings tab. */}
      }
      if(alive&&missing.length)refresh();
    }
    void hydrate();
    return ()=>{alive=false};
  },[missingIds]);
  const [invite,setInvite]=useState(false);
  const [list,setList]=useState<BindingRecord[]>([]);
  const [selected,choose]=useState<string[]>([]);
  const [query,search]=useState('');
  const [error,report]=useState('');
  const [busy,setBusy]=useState(false);
  useEffect(()=>{
    if(!invite)return;
    let alive=true;
    api.listCandidates(mode).then(r=>{if(alive)setList(r.bindings)}).catch(e=>{if(alive)report(e.message)});
    return ()=>{alive=false};
  },[invite,mode]);
  const [pending,setPending]=useState<string|null>(null);
  const manager=members.find(m=>m.isManager);
  async function changeManager(m:Member){
    setBusy(true);
    report('');
    try{
      await api.updateMember(room,m.memberId,m.isManager
        ?{isManager:false}
        :{isManager:true,toolScope:'collaborate'});
      await refresh();
      setPending(null);
    }catch(e){report((e as Error).message)}finally{setBusy(false)}
  }
  const candidates=list.filter(b=>b.status==='active'&&!members.some(m=>m.bindingId===b.id)
    &&[b.nativeTitle,b.product,b.sessionTail,b.projectPath].join(' ').toLowerCase().includes(query.toLowerCase()));
  return <>
    <header className="rail-head">群聊成员 <small>{String(members.length).padStart(2,'0')}</small>
    <button className="invite-inline" disabled={!room||busy} onClick={()=>{setPending(null);setInvite(!invite);report('');choose([]);search('')}}>{invite?'返回列表':<><Icon name="plus" size={14}/>邀请成员</>}</button></header>
    {!invite&&children}
    {invite?<div className="rail-form">
      <input autoFocus placeholder="搜索会话、产品或路径" value={query} onChange={e=>search(e.target.value)}/>
      <button className="btn-primary" disabled={busy||!selected.length} onClick={async()=>{
        setBusy(true);
        try{
          const r=await api.addMembers(room,selected);
          refresh();
          if(r.results.some(x=>x.status==='error'))throw Error('部分会话未加入，请检查连接状态');
          setInvite(false);
        }catch(e){report((e as Error).message)}finally{setBusy(false)}
      }}>加入本群 · {selected.length}</button>
      {error&&<small>{error}</small>}
      <button onClick={directory}>去成员库发现更多 →</button>
      {candidates.map(b=><label key={b.id} title={b.projectPath}>
        <input type="checkbox" checked={selected.includes(b.id)} onChange={e=>choose(e.target.checked?[...selected,b.id]:selected.filter(x=>x!==b.id))}/>
        {b.nativeTitle||b.displayName}<small>{b.product} / {b.sessionTail}</small></label>)}
      {!candidates.length&&<small>没有匹配的可邀请会话</small>}
    </div>:members.map(m=><div key={m.memberId} className="person">
      <div className="seat-row">
      <button onClick={e=>inspect(m,{x:e.clientX,y:e.clientY})} title={m.nativeTitle}>
        <Avatar name={m.displayName} color={m.avatarColor} product={m.product} avatar={m.avatar}/>
        <span className="seat-name"><strong>{m.displayName}</strong>
          <small title={m.product+' / '+m.sessionTail}><span>{m.product}</span> / {m.sessionTail}</small>
        </span>
        <small className="seat-model">{m.isManager&&<b>管理员</b>}{(m.paused||m.onlineState==='offline')&&<b>{m.paused?'已暂停':'离线'}</b>}<span title={m.modelOverride||m.model}>{m.modelOverride&&m.product==='antigravity'?'指定 ':''}{m.modelOverride||m.model||(mode==='demo'?'模拟回复':'跟随原会话')}</span>
          <span> · {m.modelOverride?m.effortOverride||'默认':m.effort||(mode==='demo'?'默认':'深度未知')}</span></small>
      </button>
      <button className="manager-action" data-active={!!m.isManager} disabled={busy}
        aria-expanded={pending===m.memberId}
        title={(m.isManager?'撤销管理员 · ':'设为管理员 · ')+m.displayName}
        onClick={()=>{report('');setPending(pending===m.memberId?null:m.memberId)}}>
        <Icon name="crown" size={18}/>
      </button>
      <button aria-pressed={targets.includes(m.memberId)} title={'点名 '+m.displayName} onClick={()=>toggle(m.memberId)}><Icon name="at" size={17}/></button>
      </div>
      {pending===m.memberId&&<div className="manager-confirm">
        <strong>{m.isManager?'撤销':'指派'}「{m.displayName}」{m.isManager?'的管理员身份？':'为管理员？'}</strong>
        <p>{m.isManager?'未完成的派单授权将失效，协作权限保留。':<>
          {manager&&'将替换「'+manager.displayName+'」。'}
          {m.toolScope!=='collaborate'&&'将开启协作权限。'}
          无需点名即可参与可见讨论，可向其他成员派单。每次判断都会消耗发言额度。
        </>}</p>
        {error&&<p role="alert">{error}</p>}
        <button disabled={busy} onClick={()=>setPending(null)}>取消</button>
        <button className="btn-primary" disabled={busy} onClick={()=>changeManager(m)}>
          {m.isManager?'确认撤销':'确认指派'}
        </button>
      </div>}
    </div>)}
  </>
}

export function ModelSettings({seat,done,refresh}:{seat:Member;done:()=>void;refresh:()=>void}){
  const [revision,retry]=useState(0);
  const [profile,load]=useState<Awaited<ReturnType<typeof api.profile>>>();
  const [model,setModel]=useState('');
  const [effort,setEffort]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,report]=useState('');
  useEffect(()=>{
    let alive=true;
    api.profile(seat).then(p=>{
      if(!alive)return;
      load(p);refresh();
      const m=p.member,original=p.kind==='opencode';
      setModel((original?m.model:m.modelOverride)||'');
      setEffort((original?m.effort:m.effortOverride)||'');
    }).catch(e=>{if(alive)report(e.message)});
    return ()=>{alive=false};
  },[seat,revision]);
  async function save(reset=false){
    const confirmed=profile?.kind==='opencode';
    if(profile?.kind==='antigravity'&&model&&!reset&&!window.confirm('以后将以用户身份向该对话发送本群通知，可能改变原会话模型。继续吗？'))return;
    if(confirmed&&!window.confirm('将改变 OpenCode 原会话，也会影响使用它的其他群。继续吗？'))return;
    setBusy(true);
    try{
      await api.profile(seat,{model:reset?'':model,effort:reset?'':effort,confirmed:confirmed||profile?.kind==='antigravity'&&!reset&&!!model});
      refresh();done();
    }catch(e){report((e as Error).message)}finally{setBusy(false)}
  }
  const choice=profile?.options.find(o=>o.id===model);
  return <div className="settings-form">
    {error&&<p role="alert">{error}</p>}
    {(error||(profile&&profile.kind!=='readonly'&&!profile.options.length))&&
      <button className="btn-outline" disabled={busy} onClick={()=>{load(undefined);report('');retry(r=>r+1)}}>{error?'重新读取':'暂无可选模型，重新读取'}</button>}
    {!profile&&!error&&'正在读取原会话…'}
    {profile&&<>
      <p>{profile.kind==='antigravity'?'上次群聊运行':'原会话'}　{profile.member.model||'未提供'} / {profile.member.effort||'深度未知'}</p>
      <p>{{readonly:'此连接未提供模型切换，请在原应用调整。',demo:'演示设置仅保存在本群，不调用模型。',
        antigravity:'预设取决于账号可用范围。指定后按用户消息投递，可能改变原会话模型。实际值以回复时 Hook 回报为准。恢复跟随仅清除本群指定。',
        codex:'本群后续发言使用所选配置。若桌面正持有线程且设置不一致，投递会被拒绝，请跟随原会话。',
        opencode:'修改会同步到 OpenCode 原会话及其他群。变体由模型提供，含义可能不同。'}[profile.kind]}</p>
      {profile.kind!=='readonly'&&<>
        <label className="field">模型<select value={model} onChange={e=>{setModel(e.target.value);setEffort('')}}>
          {profile.kind!=='opencode'?<option value="">跟随原会话</option>:!choice&&<option value={model} disabled>请选择可用模型</option>}
          {profile.options.map(o=><option key={o.id}>{o.id}</option>)}</select></label>
        <label className="field">思考深度 / 变体<select disabled={!choice?.efforts.length} value={effort} onChange={e=>setEffort(e.target.value)}>
          <option value="">默认</option>{choice?.efforts.map(e=><option key={e}>{e}</option>)}</select></label>
        <button className="btn-primary" disabled={busy||(!choice&&(!!model||profile.kind==='opencode'))} onClick={()=>save()}>保存设置</button>
      </>}
    </>}
    {seat.modelOverride&&<button className="btn-outline" disabled={busy} onClick={()=>save(true)}>恢复跟随</button>}
    <button className="btn-outline" onClick={done}>关闭</button>
  </div>
}

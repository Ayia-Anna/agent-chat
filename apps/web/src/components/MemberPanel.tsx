import {useEffect,useId,useLayoutEffect,useRef,useState} from 'react';
import type {RoomMemberRecord as Member} from '@agent-chat/shared';
import {api,fileBlob} from '../api';

const paths:Record<string,string>={
  person:'M7 9a5 5 0 1 0 10 0a5 5 0 1 0-10 0 M3 22v-2c0-8 18-8 18 0v2',
  hex:'M12 2 21 6.6V17L12 22 3 17V6.6Z M8 9l3 3-3 3 M13 15h3',
  arrow:'M2.5 19 12 3l9.5 16 M7.5 16l4.5-3 4.5 3',
  terminal:'M2 5h20v14H2z M7 9l3 3-3 3 M12 15h4',
};
const choices={auto:'自动',initial:'首字',person:'人物',hex:'六角',arrow:'尖峰',terminal:'终端'};
const defaults:Record<string,string>={human:'person',codex:'hex',antigravity:'arrow',opencode:'terminal'};
const urls=new Map<string,{promise:Promise<string>;refs:number}>();

const productColors:Record<string,string>={codex:'#FFBF48',antigravity:'#7FDECF',opencode:'#CCA8ED','deepseek-harness':'#95BFEA','kimi-code':'#E2DDC7'};
export function ProductIcon({product,name,disabled=false}:{product:string;name:string;disabled?:boolean}){
  return <Avatar product={product} name={name} color={disabled?'#888680':productColors[product]??'#F4F0E5'}/>;
}

export function Avatar({name,color,product,avatar='auto',large=false}:{name:string;color:string;product:string;avatar?:string;large?:boolean}){
  const icon=avatar==='auto'?defaults[product]||'initial':avatar;
  const [img,setImg]=useState('');
  useEffect(()=>{
    setImg('');
    if(!/^[a-f0-9-]{36}$/.test(icon))return;
    const entry=urls.get(icon)??{promise:fileBlob(icon,true,'avatars').then(b=>URL.createObjectURL(b)).catch(()=>''),refs:0};
    urls.set(icon,entry);entry.refs++;
    let active=true;
    entry.promise.then(url=>{if(active)setImg(url)});
    return ()=>{active=false;if(!--entry.refs){urls.delete(icon);entry.promise.then(url=>URL.revokeObjectURL(url))}};
  },[icon]);
  const src=icon.startsWith('data:image/webp;')?icon:img;
  return <span aria-hidden className={'avatar seat-icon'+(large?' lg':'')} style={{background:color}}>
    {src?<img src={src} alt=""/>:paths[icon]?<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinejoin="round">
      <path d={paths[icon]}/></svg>:Array.from(name.trim())[0]}
  </span>
}

async function rasterize(file:File){
  if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>5*1024*1024)throw Error('请选 5 MiB 内的 PNG、JPEG 或 WebP');
  const bitmap=await createImageBitmap(file);
  try{
    const size=Math.min(bitmap.width,bitmap.height);
    const canvas=document.createElement('canvas');canvas.width=canvas.height=160;
    canvas.getContext('2d')!.drawImage(bitmap,(bitmap.width-size)/2,(bitmap.height-size)/2,size,size,0,0,160,160);
    return canvas.toDataURL('image/webp',0.87);
  }finally{bitmap.close()}
}

function OpenCodeRules({seat}:{seat:Member}){
  const [rules,setRules]=useState<{blocked:boolean;external:boolean}>();
  const [error,report]=useState('');
  const [busy,setBusy]=useState(false);
  useEffect(()=>{
    api.sessionRules(seat).then(setRules).catch(e=>report(e.message));
  },[seat]);
  async function toggle(){
    if(!rules||!confirm('立即修改 OpenCode 原会话的工具规则，同一会话在其他群也会受影响。继续吗？'))return;
    setBusy(true);
    try{setRules(await api.sessionRules(seat,false));report('')}
    catch(e){report((e as Error).message)}finally{setBusy(false)}
  }
  if (!rules?.blocked && !rules?.external) return null;
  return <div className="native-tools">
    <p>{error||(rules.external?'OpenCode 已在原应用中禁用工具。':'此 OpenCode 会话此前已禁用工具。')}</p>
    {rules.blocked&&<button className="btn-outline" disabled={busy} onClick={toggle}>恢复之前的工具规则</button>}
  </div>
}

function PermissionRow({title,description,checked,change}:{
  title:string;description:string;checked:boolean;change:(enabled:boolean)=>void;
}){
  const hint=useId();
  return <label>
    <span>{title}<small id={hint}>{description}</small></span>
    <input type="checkbox" role="switch" aria-label={title} aria-describedby={hint}
      checked={checked} onChange={e=>change(e.target.checked)}/>
  </label>
}

export type Anchor={x:number;y:number};
export function MemberPanel({seat,anchor,close,refresh,modelTab,live}:{live:boolean;seat:Member;anchor:Anchor;close:()=>void;refresh:()=>void;modelTab:React.ReactNode}){
  const [tab,select]=useState('资料');
  const [avatar,pick]=useState(seat.avatar??'auto');
  const [name,rename]=useState(seat.displayName);
  const [manager,setManager]=useState(!!seat.isManager);
  const [scope,setScope]=useState(seat.toolScope??'collaborate');
  const [allow,permit]=useState(seat.allowExports!==false);
  const [native,setNative]=useState(seat.allowNativeOutput);
  const previousWrite=!!seat.autoApprove?.includes('worktree.write');
  const [autoWrite,setAutoWrite]=useState(previousWrite);
  const [error,report]=useState('');
  const [busy,setBusy]=useState(false);
  const ref=useRef<HTMLDivElement>(null);
  // Removing a resolved approval also removes its focused button.
  useLayoutEffect(()=>{
    function escape(e:KeyboardEvent){if(e.key==='Escape')close()}
    document.addEventListener('keydown',escape);
    return ()=>document.removeEventListener('keydown',escape);
  },[close]);
  useLayoutEffect(()=>{
    const el=ref.current!;
    function fit(){
      const {offsetWidth:w,offsetHeight:h}=el;
      el.style.left=Math.max(10,Math.min(innerWidth-w-10,anchor.x>w+24?anchor.x-w-12:anchor.x+12))+'px';
      el.style.top=Math.max(10,Math.min(innerHeight-h-10,anchor.y-40))+'px';
    }
    fit();const ro=new ResizeObserver(fit);ro.observe(el);window.addEventListener('resize',fit);
    el.focus();
    return ()=>{ro.disconnect();window.removeEventListener('resize',fit)};
  },[anchor]);
  async function apply(action='save'){
    if(action==='remove'&&!confirm('移出本群并取消尚未提交的派单？'))return;
    if(live&&action==='save'&&autoWrite&&!previousWrite&&!confirm('允许本群的 '+seat.displayName+' 自动写入隔离工作树？仅限房主提交的写入草案和指定文件。'))return;
    if(action==='save'&&manager&&!seat.isManager&&live&&!confirm('设为本群唯一管理员？它可主动参与可见讨论并向成员派单。判断后沉默也会消耗额度。原管理员将被替换。'))return;
    setBusy(true);
    try{
      if(action==='remove')await api.removeMember(seat.roomId,seat.memberId);
      else await api.updateMember(seat.roomId,seat.memberId,action==='pause'?{paused:!seat.paused}:{
        isManager:manager!==!!seat.isManager?manager:undefined,
        displayName:name.trim(),avatar:avatar!==seat.avatar?avatar:undefined,toolScope:scope,allowExports:allow,
        allowNativeOutput:native!==seat.allowNativeOutput?native:undefined,
        autoApprove:autoWrite===previousWrite?undefined:autoWrite?['worktree.write']:[],
      });
      refresh();close();
    }catch(e){report((e as Error).message)}finally{setBusy(false)}
  }
  return <div className="member-mask" onMouseDown={e=>{if(e.target===e.currentTarget)close()}}>
    <div className="member-panel" role="dialog" aria-label="成员设置" tabIndex={-1} ref={ref}>
      <header><Avatar name={name} color={seat.avatarColor} product={seat.product} avatar={avatar} large/>
        <div><strong>{name}</strong><small>{seat.product} / {seat.sessionTail||'本地'} · 发言 {seat.speechCount??0} 次</small></div>
        <button onClick={close} aria-label="关闭成员设置">×</button></header>
      <div className="member-tabs">{(seat.memberType==='agent'?['资料','头像','模型与思考深度','权限']:['头像']).map(t=>
        <button key={t} aria-pressed={t===tab||seat.memberType==='human'} onClick={()=>{select(t);report('')}}>{t}</button>)}</div>
      {seat.memberType==='agent'&&tab==='资料'&&<>
        <label className="field">群内昵称<input maxLength={36} value={name} onChange={e=>rename(e.target.value)}/></label>
        <p>{seat.nativeTitle||seat.roleNote}</p>
        <label className="member-manager"><input type="checkbox" checked={manager} onChange={e=>{
          setManager(e.target.checked);if(e.target.checked)setScope('collaborate');
        }}/>设为本群管理员</label>
        <p>每群一位。管理员可主动参与可见讨论、点名派单，无审批权。即使选择沉默也会消耗额度。</p>
        <div className="seat-actions"><button onClick={()=>apply('pause')} disabled={busy}>{seat.paused?'恢复派单':'暂停派单'}</button>
          <button onClick={()=>apply('remove')} disabled={busy}>移出本群</button></div>
      </>}
      {(tab==='头像'||seat.memberType==='human')&&<>
        <div className="icon-options">{Object.entries(choices).map(([id,label])=>
          <button key={id} aria-pressed={id===avatar} onClick={()=>pick(id)}>
            <Avatar name={name} product={seat.product} color={seat.avatarColor} avatar={id} large/>{label}</button>)}</div>
        <label className="upload-avatar">＋ 上传头像<input type="file" hidden accept="image/jpeg,image/png,image/webp" onChange={async e=>{
          const file=e.target.files?.[0];e.target.value='';if(!file)return;
          setBusy(true);
          try{pick(await rasterize(file));report('')}catch{report('图片读取失败，请检查大小和格式')}finally{setBusy(false)}
        }}/></label><small>PNG / JPG / WebP · 5 MiB 以内，居中裁切</small>
      </>}
      {tab==='模型与思考深度'&&modelTab}
      {tab==='权限'&&<>
        <label className="field">本群可用工具<select value={scope} onChange={e=>{setScope(e.target.value as typeof scope);if(e.target.value!=='collaborate')setManager(false)}}>
          <option value="reply">接收与回复</option>
          <option value="read">接收、回复和读取群材料</option>
          <option value="collaborate">读取群材料并可向其他成员提问</option>
        </select></label>
        <section className="member-permissions" aria-label="文件与工具权限">
          <PermissionRow title="允许回传附件" checked={allow} change={permit}
            description="附件引用原文件，打开时显示最新内容。"/>
          {native!==undefined&&<PermissionRow title="允许原生生成文件和图片" checked={native} change={setNative}
            description={live&&seat.allowNativeOutput&&!native
              ? '保存后取消当前生成请求，保留已写入的文件。原应用可能仍在运行。'
              : '可直接修改项目文件，生图可能消耗额度。'}/>}
          <PermissionRow title="自动允许写入隔离工作树" checked={autoWrite} change={setAutoWrite}
            description="仅限房主指定的文件，关闭后逐次审批。"/>
        </section>
        {seat.product==='opencode'&&live&&<OpenCodeRules seat={seat}/>}
      </>}
      {error&&<p role="alert">{error}</p>}
      {tab!=='模型与思考深度'&&<footer><button onClick={close}>取消</button>
        <button className="btn-primary" disabled={busy||!name.trim()} onClick={()=>apply()}>保存</button></footer>}
    </div>
  </div>
}

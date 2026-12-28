import type {TabKey} from './WorkspaceRail';
import {Icon} from './Icon';

type Props={
  back?:()=>void;
  forward?:()=>void;
  tab:TabKey;
  live:boolean;
  updateVersion?:string;
  onUpdate:()=>void;
  connection:'connecting'|'online'|'retrying';
};

const labels:Record<TabKey,string>={
  chat:'REVIEW LOG',sessions:'MEMBER LIBRARY',approvals:'ACCESS REVIEW',
  tasks:'WORK LOG',settings:'PREFERENCES'
};

export function TitleTools({back,forward,tab,live,connection,updateVersion,onUpdate}:Props){
  return <>
    <div className="title-tools">
      <button title="后退" disabled={!back} onClick={back}><Icon name="right" size={16}/></button>
      <button title="前进" disabled={!forward} onClick={forward}><Icon name="right" size={16}/></button>
    </div>
    <span className="title-section">
      <svg width="72" height="8" viewBox="0 0 72 8" fill="currentColor" aria-hidden="true">
        <rect width="48" height="8" fill="var(--accent)"/>
        <rect x="52" width="8" height="8"/>
        <rect x="64" width="2" height="8"/>
        <rect x="70" width="2" height="8"/>
      </svg>
      {labels[tab]}
    </span>
    {updateVersion && <button className="title-update" onClick={onUpdate}
      title={'查看 v'+updateVersion+' 更新内容'} aria-label={'查看新版本 v'+updateVersion}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
        strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 11V2m-4 4 4-4 4 4M3 14h10"/>
      </svg>
      <span>有新版本</span>
    </button>}
    <div className="title-status" role="status" data-connection={connection}>
      <span>{{connecting:'连接中',online:'本地服务已连接',retrying:'服务重连中'}[connection]}</span>
      <span>{live?'真实工作区':'演示区'}<span className="mode-detail">{live?' · 按授权投递':' · 模拟回复'}</span></span>
    </div>
  </>;
}

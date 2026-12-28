import {createContext,useContext,type ReactNode} from 'react';
import {Icon} from './Icon';

export type TabKey='chat'|'sessions'|'approvals'|'tasks'|'settings';
type Navigation={
  tab:TabKey;
  navigate:(key:TabKey)=>void;
  back:()=>void;
  pending:number;
};
export const NavigationContext=createContext<Navigation|null>(null);

const warm={
  sessions:()=>import('./SessionsView'),approvals:()=>import('./ApprovalsView'),
  tasks:()=>import('./TasksView'),settings:()=>import('./SettingsView'),
};
const pages=[
  ['sessions','成员库'],
  ['approvals','审批中心'],
  ['tasks','任务与结论'],
  ['settings','设置']
] as const;

export function WorkspaceRail({children,projects=false,close}:{children:ReactNode;projects?:boolean;close?:()=>void}){
  const {tab,navigate,back,pending}=useContext(NavigationContext)!;
  const go=(key:TabKey)=>{close?.();navigate(key)};
  return <aside className={'sidebar workspace-rail'+(projects?' projects':'')}>
    {!projects&&<button className="rail-return" onClick={back}><Icon name="back"/>{tab==='settings'?'返回':'返回群聊'}</button>}
    <div className="rail-scroll">{children}</div>
    {(!projects||tab==='chat')&&<nav className="rail-links" aria-label="主导航">
      {pages.map(([key,label])=><button key={key} className="rail-link" aria-current={tab===key?'page':undefined} onPointerEnter={()=>void warm[key]()} onFocus={()=>void warm[key]()} onClick={()=>go(key)}>
        <Icon name={key} size={17}/>{label}
        {key==='approvals'&&pending>0&&<span className="tab-badge">{String(pending).padStart(2,'0')}</span>}
      </button>)}
    </nav>}
  </aside>
}


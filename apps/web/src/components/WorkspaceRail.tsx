import {createContext,useContext,type ReactNode} from 'react';
import {Icon} from './Icon';

export type TabKey='chat'|'sessions'|'approvals'|'tasks'|'settings';
type Navigation={
  tab:TabKey;
  navigate:(key:TabKey)=>void;
  back:()=>void;
  pending:number;
  live:boolean;
  switchMode:()=>void;
};
export const NavigationContext=createContext<Navigation|null>(null);

const pages=[
  ['sessions','成员库'],
  ['approvals','审批中心'],
  ['tasks','任务与结论'],
  ['settings','设置']
] as const;

export function WorkspaceRail({children,projects=false,close}:{children:ReactNode;projects?:boolean;close?:()=>void}){
  const {tab,navigate,back,pending,live,switchMode}=useContext(NavigationContext)!;
  const go=(key:TabKey)=>{close?.();navigate(key)};
  return <aside className={'sidebar workspace-rail'+(projects?' projects':'')}>
    {!projects&&<button className="rail-return" onClick={back}><Icon name="back"/>{tab==='settings'?'返回':'返回群聊'}</button>}
    <div className="rail-scroll">{children}</div>
    {(!projects||tab==='chat')&&<nav className="rail-links" aria-label="主导航">
      <button className={'status-pill '+(live?'live':'')} onClick={switchMode}
        title={live?'切换到演示区':'切换到真实工作区'}>
        <span className="dot"/>{live?'真实工作区':'演示区 · 模拟回复'}<Icon name="swap" size={14}/>
      </button>
      {pages.map(([key,label])=><button key={key} className="rail-link" aria-current={tab===key?'page':undefined} onClick={()=>go(key)}>
        <Icon name={key} size={17}/>{label}
        {key==='approvals'&&pending>0&&<span className="tab-badge">{String(pending).padStart(2,'0')}</span>}
      </button>)}
    </nav>}
  </aside>
}


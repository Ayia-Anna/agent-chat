import {useEffect, useState} from 'react';

type Bridge = {
  postMessage(command:string):void;
  addEventListener(type:'message', handler:(event:MessageEvent)=>void):void;
  removeEventListener(type:'message', handler:(event:MessageEvent)=>void):void;
};

export function WindowControls(){
  const [state,setState]=useState<'normal'|'maximized'>();
  const bridge=(window as Window & {chrome?:{webview?:Bridge}}).chrome?.webview;
  useEffect(()=>{
    if(!bridge)return;
    function received(event:MessageEvent){
      if(event.data==='window:normal')setState('normal');
      if(event.data==='window:maximized')setState('maximized');
    }
    bridge.addEventListener('message',received);
    bridge.postMessage('window:ready');
    return ()=>bridge.removeEventListener('message',received);
  },[bridge]);
  if(!state||!bridge)return null;
  const maximized=state==='maximized';
  const controls=[
    ['minimize','最小化','M2 8.5h12'],
    ['toggle',maximized?'还原':'最大化',maximized?'M5 4V2.5h8.5V11H12 M2.5 5h8.5v8.5H2.5z':'M2.5 2.5h11v11h-11z'],
    ['close','关闭并收至托盘','M3 3l10 10M3 13L13 3']
  ];
  // Mouse clicks should leave focus in the editor when the window is restored.
  return <div className="window-controls" role="group" aria-label="窗口控制"
    onMouseDown={event=>{if(event.button===0)event.preventDefault();}}>
    {controls.map(([action,title,path])=><button key={action} title={title} aria-label={title}
      onClick={()=>bridge.postMessage('window:'+action)}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d={path}/></svg>
    </button>)}
  </div>;
}

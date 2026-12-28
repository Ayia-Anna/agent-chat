import {lazy, Suspense, type ComponentProps} from 'react';

const Renderer=lazy(()=>import('./Markdown').then(m=>({default:m.Markdown})));
export function Markdown(props:ComponentProps<typeof Renderer>){
  return <Suspense fallback={<div className="markdown" style={{whiteSpace:'pre-wrap'}}>{props.text}</div>}>
    <Renderer {...props}/>
  </Suspense>;
}

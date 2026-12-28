import {useEffect, useRef, useState} from 'react';
import {renderDiagram} from './renderDiagram';

export default function Diagram({source}:{source:string}) {
  const [url,setUrl]=useState<string|null>();
  const [code,showCode]=useState(false);
  const [zoom,setZoom]=useState(1);
  const dialog=useRef<HTMLDialogElement>(null);
  function enlarge() {
    setZoom(1);
    dialog.current?.showModal();
  }
  useEffect(()=>{
    const controller=new AbortController();
    let objectUrl:string|undefined;
    setUrl(undefined);
    renderDiagram(source,controller.signal).then(svg=>{
      if (controller.signal.aborted) return;
      // An SVG image cannot execute scripts, follow links or load remote resources.
      if (svg) objectUrl=URL.createObjectURL(new Blob([svg],{type:'image/svg+xml'}));
      setUrl(objectUrl ?? null);
    });
    return ()=>{
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  },[source]);

  return <figure className="md-diagram">
    <figcaption>
      <span>{url===null ? '图表解析失败，已显示源码' : url ? 'Mermaid' : '正在绘制图表…'}</span>
      {url!==null && <button type="button" onClick={()=>showCode(!code)}>{code?'图表':'源码'}</button>}
      {url && !code && <button type="button" onClick={enlarge}>放大查看</button>}
    </figcaption>
    {code || url===null ? <pre><code>{source}</code></pre> : url &&
      <button type="button" className="diagram-image" aria-label="放大 Mermaid 图表"
        onClick={enlarge}>
        <img src={url} alt="Mermaid 图表" onError={()=>setUrl(null)}/>
      </button>}
    <dialog className="diagram-dialog" ref={dialog} aria-label="查看 Mermaid 图表"
      onClick={e=>{if(e.target===dialog.current)dialog.current.close()}}
      onCancel={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()}>
      <header>
        <strong>Mermaid</strong>
        <button type="button" aria-label="缩小" disabled={zoom<=.5} onClick={()=>setZoom(zoom-.25)}>−</button>
        <button type="button" title="适应窗口" onClick={()=>setZoom(1)}>{Math.round(zoom*100)}%</button>
        <button type="button" aria-label="放大" disabled={zoom>=5} onClick={()=>setZoom(zoom+.25)}>＋</button>
        <button type="button" onClick={()=>dialog.current?.close()}>关闭</button>
      </header>
      {url && <div className="diagram-scroll"><img src={url} alt="Mermaid 图表" style={{width:zoom*100+'%',height:zoom*100+'%',objectFit:'contain'}}/></div>}
    </dialog>
  </figure>;
}

/// <reference types="vite/client" />
import {useEffect,useRef,useState} from 'react';
import {getDocument,GlobalWorkerOptions,type PDFDocumentProxy} from 'pdfjs-dist';
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
GlobalWorkerOptions.workerSrc=worker;

export default function PdfView({blob,fail}:{blob:Blob;fail:()=>void}){
  const [pdf,setPdf]=useState<PDFDocumentProxy>();
  const [page,to]=useState(1);
  const [zoom,setZoom]=useState(1);
  const canvas=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    let live=true;
    let task:ReturnType<typeof getDocument>|undefined;
    blob.arrayBuffer().then(data=>{
      if(!live)return;
      task=getDocument({data,useWorkerFetch:false,useWasm:false,useSystemFonts:true,maxImageSize:16000000});
      task.onPassword=()=>{fail();void task?.destroy()};
      return task.promise;
    }).then(d=>{if(live)setPdf(d)}).catch(()=>{if(live)fail()});
    return ()=>{live=false;void task?.destroy()};
  },[blob,fail]);
  useEffect(()=>{
    const el=canvas.current;
    if(!pdf||!el)return;
    let live=true;
    let drawing:{cancel:()=>void}|undefined;
    pdf.getPage(page).then(p=>{
      if(!live)return;
      const base=p.getViewport({scale:1});
      const width=Math.max(250,el.parentElement!.clientWidth-36)*zoom;
      const scale=Math.min(width*Math.min(2,window.devicePixelRatio)/base.width,Math.sqrt(12000000/(base.width*base.height)),8000/Math.max(base.width,base.height));
      const viewport=p.getViewport({scale});
      el.width=viewport.width;el.height=viewport.height;el.style.width=width+'px';
      el.parentElement!.scrollTop=0;
      const render=p.render({canvas:el,viewport});
      drawing=render;
      return render.promise;
    }).catch(()=>{if(live)fail()});
    return ()=>{live=false;drawing?.cancel()};
  },[page,zoom,pdf,fail]);
  if(!pdf)return <p role="status">正在读取 PDF…</p>;
  return <div className="view-pages">
    <div className="view-tools">
      <button disabled={page<=1} onClick={()=>to(page-1)}>上一页</button>
      <span>{page} / {pdf.numPages}</span>
      <button disabled={page>=pdf.numPages} onClick={()=>to(page+1)}>下一页</button>
      <button aria-label="缩小" disabled={zoom<=.5} onClick={()=>setZoom(zoom-.25)}>−</button>
      <button onClick={()=>setZoom(1)}>{Math.round(zoom*100)}%</button>
      <button aria-label="放大" disabled={zoom>=3} onClick={()=>setZoom(zoom+.25)}>＋</button>
    </div>
    <div className="view-scroll"><canvas ref={canvas}/></div>
  </div>;
}

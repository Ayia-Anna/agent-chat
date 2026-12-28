import {useEffect, useRef, useState, lazy, Suspense} from 'react';
import {createPortal} from 'react-dom';
import type {Attachment} from '@agent-chat/shared';
import {Icon} from './Icon';
import {Markdown} from './DeferredMarkdown';
import './attachment-viewer.css';

const Pdf = lazy(()=>import('./PdfView'));
const Sheet = lazy(()=>import('./SheetView'));
const Office = lazy(()=>import('./OfficeView'));
const Source = lazy(()=>import('./SourceView'));
const Html = lazy(()=>import('./HtmlView'));

export function attachmentKind(file: Attachment) {
  const ext=file.name.toLowerCase().split('.').pop()!;
  if (file.mime==='application/pdf'||ext==='pdf') return 'pdf';
  if (/^(mp3|flac|wav|aac|m4a|oga|ogg|opus|weba|aiff?)$/.test(ext)||file.mime.startsWith('audio/')) return 'audio';
  if (file.mime.startsWith('image/')||/^(avif|png|gif|jpe?g|webp|ico|bmp|svg)$/.test(ext)) return 'image';
  if (file.mime.startsWith('video/')||/^(mov|webm|ogv|m4v|mp4|mkv)$/.test(ext)) return 'video';
  if (/^(md|markdown|mdown|mkd)$/.test(ext)) return 'markdown';
  if (/^(html?|xhtml)$/.test(ext)) return 'html';
  if (/^(csv|tsv|xlsx?|ods)$/.test(ext)) return 'sheet';
  if (/^(docx|pptx|odt|odp)$/.test(ext)) return 'office';
  if (/^(txt|log|jsonl?|jsonc|ipynb|xml|toml|yaml|yml|ini|env|cfg|conf|css|scss|less|[cm]?[jt]sx?|vue|svelte|pyw?|pyi|java|kt|c|cc|cpp|h|hpp|cs|go|rb|rs|php|lua|sh|bash|bat|cmd|ps1|sql|swift|dart|r|diff|patch|tex|srt|vtt|lrc|ass|glsl|hlsl|gitignore|dockerfile|makefile|license|readme)$/.test(ext)||file.mime.startsWith('text/')) return 'text';
  return 'local';
}
export type ViewerKind = ReturnType<typeof attachmentKind>;
export function localBridge(){
  return (window as Window & {chrome?:{webview?:{postMessage(command:string):void}}}).chrome?.webview;
}
export function openOriginal(file:Attachment) {
  localBridge()?.postMessage('attachment:'+file.id);
}

function DocumentBody({file,kind,blob,source,fail}:{file:Attachment;kind:ViewerKind;blob:Blob;source:boolean;fail:()=>void}){
  const [text,setText]=useState<string>();
  const [url,setUrl]=useState('');
  const ext=file.name.toLowerCase().split('.').pop()!;
  useEffect(()=>{
    if (['image','audio','video'].includes(kind)){
      const types:Record<string,string>={m4a:'audio/mp4',mp3:'audio/mpeg',opus:'audio/ogg',weba:'audio/webm',mov:'video/quicktime',ogv:'video/ogg'};
      const mime=types[ext] || (blob.type==='application/octet-stream'?kind+'/'+ext:blob.type);
      const src=URL.createObjectURL(blob.slice(0,blob.size,mime));
      setUrl(src);
      return ()=>URL.revokeObjectURL(src);
    }
    if (!['markdown','html','text'].includes(kind)) return;
    let live=true;
    blob.arrayBuffer().then(data=>{
      if(!live)return;
      const bytes=new Uint8Array(data);
      const charset=bytes[0]===255&&bytes[1]===254?'utf-16le':bytes[0]===254&&bytes[1]===255?'utf-16be':'utf-8';
      let raw:string;
      try { raw=new TextDecoder(charset,{fatal:true}).decode(bytes); }
      catch { raw=new TextDecoder('gb18030',{fatal:true}).decode(bytes); }
      if(raw.includes('\0')) throw Error();
      setText(raw);
    }).catch(()=>{if(live)fail()});
    return ()=>{live=false};
  },[blob,kind,ext,fail]);
  if (kind==='image'&&url)return <img className="view-image" alt={file.name} src={url} onError={fail}/>;
  if (kind==='video'&&url)return <video controls controlsList="nodownload" src={url} onError={fail}/>;
  if (kind==='audio'&&url)return <audio controls controlsList="nodownload" src={url} onError={fail}/>;
  if (kind==='pdf')return <Pdf blob={blob} fail={fail}/>;
  if (kind==='sheet')return <Sheet blob={blob} ext={ext} fail={fail}/>;
  if (kind==='office')return <Office blob={blob} ext={ext} fail={fail}/>;
  if (text===undefined)return <p role="status">正在读取…</p>;
  if (!source&&text.length<=512*1024){
    if(kind==='markdown')return <article><Markdown text={text}/></article>;
    if(kind==='html')return <Html text={text}/>;
  }
  return <Source text={text} ext={ext}/>;
}

export function AttachmentViewer({file,kind,load,close}:{file:Attachment;kind:ViewerKind;load:()=>Promise<Blob>;close:()=>void}){
  const ref=useRef<HTMLDialogElement>(null);
  const [blob,setBlob]=useState<Blob>();
  const [source,showSource]=useState(false);
  const [error,setError]=useState(false);
  const [fail]=useState(()=>()=>setError(true));
  const [copied,copy]=useState('');
  useEffect(()=>{
    let live=true;
    const dialog=ref.current!;
    dialog.showModal();
    if(kind!=='local')load().then(b=>{if(live)setBlob(b)}).catch(()=>{if(live)fail()});
    return ()=>{live=false;dialog.close()};
  },[]);
  return createPortal(<dialog ref={ref} aria-label={'预览 '+file.name} className="attachment-viewer"
    onCancel={close} onClick={e=>{if(e.target===ref.current)close()}}>
    <div className="viewer-box">
      <header>
        <Icon name="document" size={19}/><strong title={file.path}>{file.name}</strong>
        {(kind==='markdown'||kind==='html')&&blob&&blob.size<=512*1024&&
          <button aria-pressed={source} onClick={()=>showSource(!source)}>{source?'预览':'源码'}</button>}
        {file.path&&<button onClick={async()=>{try{await navigator.clipboard.writeText(file.path!);copy('已复制')}catch{copy('复制失败')}}}>{copied||'复制路径'}</button>}
        {!!localBridge()&&<button onClick={()=>openOriginal(file)}>本地打开</button>}
        <button aria-label="关闭预览" onClick={close}><Icon name="close"/></button>
      </header>
      <div className="viewer-content" key={String(source)}>
        {error||kind==='local'?<div className="view-unavailable">
          <strong>{error?'无法预览，请检查文件格式或原文件是否有变动':'请使用本地应用查看此文件'}</strong>
          <p>{file.path}</p>
        </div>:
          <Suspense fallback={<p role="status">正在加载预览…</p>}>
            {blob?<DocumentBody file={file} blob={blob} kind={kind} source={source} fail={fail}/>:<p role="status">正在读取…</p>}
          </Suspense>}
      </div>
    </div>
  </dialog>,document.body);
}

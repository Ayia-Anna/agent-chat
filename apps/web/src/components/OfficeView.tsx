import {useEffect,useState} from 'react';
import {unzipSync,strFromU8} from 'fflate';

// Read the document text and tables in their source order. Ignore all
// macros, embedded objects, relationships, and external resources.
function extract(data:Uint8Array,ext:string){
  let remaining=16*1024*1024;
  const parts=unzipSync(data,{filter:f=>{
    if(!(ext==='docx'?f.name==='word/document.xml':ext==='pptx'?/^ppt\/slides\/slide\d+\.xml$/.test(f.name):f.name==='content.xml'))return false;
    if((remaining-=f.originalSize)<0||f.originalSize>8*1024*1024)throw Error();
    return true;
  }});
  const names=Object.keys(parts).sort((a,b)=>a.localeCompare(b,'en',{numeric:true}));
  if(!names.length||names.length>500)throw Error();
  let count=0;
  const sections:string[]=[];
  for(const name of names){
    const xml=strFromU8(parts[name]);
    if(/<!DOCTYPE|<!ENTITY/i.test(xml))throw Error();
    const doc=new DOMParser().parseFromString(xml,'application/xml');
    if(doc.querySelector('parsererror'))throw Error();
    const pages=ext==='odp'?Array.from(doc.getElementsByTagNameNS('*','page')):[doc.documentElement];
    for(const page of pages){
      const lines=Array.from(page.getElementsByTagName('*')).filter(el=>['p','h'].includes(el.localName))
        .map(p=>p.textContent?.trim()).filter(Boolean);
      const text=lines.join('\n\n');
      if((count+=text.length)>2000000)throw Error();
      sections.push(text);
    }
  }
  if (!sections.some(Boolean)) throw Error();
  return sections;
}
export default function OfficeView({blob,ext,fail}:{blob:Blob;ext:string;fail:()=>void}){
  const [pages,setPages]=useState<string[]>([]);
  const [page,to]=useState(0);
  useEffect(()=>{
    let live=true;
    blob.arrayBuffer().then(data=>{if(live)setPages(extract(new Uint8Array(data),ext))}).catch(()=>{if(live)fail()});
    return ()=>{live=false};
  },[blob,ext,fail]);
  if(!pages.length)return <p role="status">正在读取文档…</p>;
  return <div className="view-pages">
    <div className="view-tools">
      <span>文字预览 · 原始排版请在本地查看</span>
      {pages.length>1&&<>
        <button disabled={!page} onClick={()=>to(page-1)}>上一页</button>
        <span>{page+1} / {pages.length}</span>
        <button disabled={page+1===pages.length} onClick={()=>to(page+1)}>下一页</button>
      </>}
    </div>
    <div className="view-scroll" key={page}><article style={{whiteSpace:'pre-wrap'}}>{pages[page]||'此页没有文字'}</article></div>
  </div>;
}

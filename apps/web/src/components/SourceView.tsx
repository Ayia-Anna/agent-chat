import {useMemo,useState} from 'react';
import hljs from 'highlight.js/lib/common';
import 'highlight.js/styles/github-dark.css';

const aliases:Record<string,string>={tsx:'typescript',jsx:'javascript',mjs:'javascript',cjs:'javascript',jsonl:'json',vue:'html',ps1:'powershell',h:'cpp',md:'markdown'};
export default function SourceView({text,ext}:{text:string;ext:string}){
  const [wrapped,wrap]=useState(true);
  const [page,setPage]=useState(0);
  const [copied,copy]=useState('');
  const step=64000;
  const pages=Math.max(1,Math.ceil(text.length/step));
  const chunk=text.slice(page*step,(page+1)*step);
  const language=aliases[ext]||ext;
  const highlighted=useMemo(()=>{
    if (!hljs.getLanguage(language)||text.length>step) return;
    return hljs.highlight(chunk,{language,ignoreIllegals:true}).value;
  },[chunk,language,text.length]);
  return <div className="view-pages">
    <div className="view-tools">
      {pages>1&&<>
        <button disabled={!page} onClick={()=>setPage(page-1)}>上一页</button>
        <span>{page+1} / {pages}</span>
        <button disabled={page+1>=pages} onClick={()=>setPage(page+1)}>下一页</button>
      </>}
      <button aria-pressed={wrapped} onClick={()=>wrap(!wrapped)}>自动换行</button>
      <button onClick={async()=>{try{await navigator.clipboard.writeText(text);copy('已复制')}catch{copy('复制失败')}}}>{copied||'复制全文'}</button>
    </div>
    <pre className={wrapped?'wrap':''} key={page}>{highlighted?
      <code dangerouslySetInnerHTML={{__html:highlighted}}/>:<code>{chunk}</code>}</pre>
  </div>;
}

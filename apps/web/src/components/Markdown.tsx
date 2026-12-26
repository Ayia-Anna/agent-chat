import type {MentionToken} from '@agent-chat/shared';
import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import gfm from 'remark-gfm';

const components: Components = {
  // Untrusted chat content must never initiate network requests on render.
  img: ({ alt }) => <span>[图片 · {alt || '外部资源未加载'}]</span>,
  a: ({ href, children }) => href && /^https?:\/\//i.test(href)
    ? <a href={href} title={href} target="_blank" rel="noopener noreferrer"
        onClick={e => { if (!window.confirm('打开外部链接？\n' + href)) e.preventDefault(); }}>{children}</a>
    : <>{children}</>,
  table: ({children}) => <div className="md-scroll"><table>{children}</table></div>,
};

export const Markdown = memo(function Markdown({text,tokens=[],openMember}:{
  text:string;tokens?:MentionToken[];openMember?:(id:string,x:number,y:number)=>void
}) {
  let source=text;
  for(let i=tokens.length-1;i>=0;i--){
    const t=tokens[i];
    if(!text.startsWith(t.label,t.start))continue;
    source=source.slice(0,t.start)+'[mention](#ac-seat-'+i+')'+source.slice(t.start+t.label.length);
  }
  return <div className="markdown">
    <ReactMarkdown remarkPlugins={[gfm]} components={!tokens.length?components:{...components,
      a:props=>{
        const index=/^#ac-seat-(\d+)$/.exec(props.href??'');
        const t=index&&tokens[Number(index[1])];
        if(!t)return <Link {...props}/>;
        return t.memberId==='__all__'?<span className="inline-mention">{t.label}</span>:
          <button type="button" className="inline-mention" onClick={e=>openMember?.(t.memberId,e.clientX,e.clientY)}>{t.label}</button>;
      }
    }}>{source}</ReactMarkdown>
  </div>;
});
const Link=components.a as React.ComponentType<React.ComponentProps<'a'>>;

import DOMPurify from 'dompurify';
import {useMemo} from 'react';
export default function HtmlView({text}:{text:string}){
  const html=useMemo(()=>{
    const body=DOMPurify.sanitize(text,{
      USE_PROFILES:{html:true},FORBID_TAGS:['form','button','input','textarea','select','video','audio','source','object','embed','iframe','link','meta','base'],
      FORBID_ATTR:['href','action','formaction','srcset','ping','target','download','background','srcdoc'],
    });
    return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>body{font:16px/1.6 system-ui;margin:24px}img{max-width:100%}</style>`+body;
  },[text]);
  return <iframe sandbox="" referrerPolicy="no-referrer" title="HTML 静态预览" srcDoc={html}/>;
}

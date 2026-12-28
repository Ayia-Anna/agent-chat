import katex from 'katex';
import 'katex/dist/katex.min.css';
import {memo} from 'react';

export default memo(function MathFormula({text,display}:{text:string;display:boolean}){
  try {
    const html=katex.renderToString(text,{
      displayMode:display, trust:false, maxSize:30, maxExpand:500, strict:'ignore', throwOnError:true,
    });
    return <span className={display?'md-equation':'md-inline-math'} title={text}
      dangerouslySetInnerHTML={{__html:html}}/>;
  } catch {
    return <code title="公式解析失败，已显示源码">{text}</code>;
  }
});

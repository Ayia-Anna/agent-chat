import {useEffect,useState} from 'react';
type SheetData={names:string[];rows:string[][];more:boolean};
export default function SheetView({blob,ext,fail}:{blob:Blob;ext:string;fail:()=>void}){
  const [data,setData]=useState<SheetData>();
  const [sheet,select]=useState(0);
  const [page,to]=useState(0);
  useEffect(()=>{
    const worker=new Worker(new URL('./sheet.worker.ts',import.meta.url),{type:'module'});
    const timer=setTimeout(()=>{worker.terminate();fail()},15000);
    worker.onerror=fail;
    worker.onmessage=e=>{
      clearTimeout(timer);
      if(!e.data)fail();
      else setData(e.data);
    };
    worker.postMessage({blob,ext,sheet});
    return ()=>{worker.terminate();clearTimeout(timer)};
  },[sheet,blob,ext,fail]);
  if(!data)return <p role="status">正在读取表格…</p>;
  const rows=data.rows.slice(page*100,page*100+100);
  return <div className="view-pages">
    <div className="view-tools">
      <select aria-label="工作表" value={sheet} onChange={e=>{select(Number(e.target.value));to(0);setData(undefined)}}>
        {data.names.map((n,i)=><option key={i} value={i}>{n}</option>)}
      </select>
      <button disabled={!page} onClick={()=>to(page-1)}>上一页</button>
      <span>{page+1} / {Math.max(1,Math.ceil(data.rows.length/100))}</span>
      <button disabled={(page+1)*100>=data.rows.length} onClick={()=>to(page+1)}>下一页</button>
      {data.more&&<span>部分显示，完整表格请在本地查看</span>}
    </div>
    <div className="view-scroll" key={page}><table className="view-table">
      <tbody>{rows.map((row,i)=><tr key={i}><th>{page*100+i+1}</th>
        {row.map((c,k)=><td key={k}>{c}</td>)}</tr>)}</tbody>
    </table>{!rows.length&&<p>工作表为空</p>}</div>
  </div>;
}

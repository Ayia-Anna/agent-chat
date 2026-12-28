import type { ProductId } from '@agent-chat/shared';
import type { RoomStore } from './store.ts';

type Stage='discovery'|'models'|'create'|'configure'|'verify'|'join'|'delivery';
type Outcome='confirmed'|'rejected'|'unknown'|'pending';
type Measurement={at:string; stage:Stage; product:ProductId; ms:number; outcome:Outcome; category:string};
const histories=new WeakMap<RoomStore,Measurement[]>();

export function diagnostics(store:RoomStore) {
  return (histories.get(store)??[]).slice().reverse();
}

// Only fixed category labels leave the process. Never serialize an exception or request.
export function timer(store:RoomStore,stage:Stage,product:ProductId) {
  const start=performance.now();
  return (outcome:Outcome,error?:unknown)=>{
    const message=error instanceof Error?error.message:'';
    const category=outcome==='confirmed'||outcome==='pending'?'none':
      /登录|账号|配对|401|403/.test(message)?'auth':
      /目录|文件夹|项目/.test(message)?'workspace':
      /模型|推理/.test(message)?'model':
      /超时|timeout/i.test(message)?'timeout':
      error instanceof RangeError?'validation':'connector';
    const rows=histories.get(store)??[];
    rows.push({at:new Date().toISOString(),stage,product,ms:Math.round(performance.now()-start),outcome,category});
    if(rows.length>500) rows.shift();
    histories.set(store,rows);
  };
}

export async function measure<T>(store:RoomStore,stage:Stage,product:ProductId,fn:()=>Promise<T>){
  const end=timer(store,stage,product);
  try{
    const data=await fn();
    end('confirmed');
    return data;
  }catch(e){
    end(['create','configure','delivery'].includes(stage)?'unknown':'rejected',e);
    throw e;
  }
}

// Only for a dedicated, idle Codex CLI thread. No global hook or trust changes.
import {setTimeout as wait} from 'node:timers/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import {localService} from '../../packages/server/src/credentials.ts';

async function resume(thread) {
  const prompt = '处理刚收到的 Agent Chat 队列通知。仅调用 room_read，回答问题后用 challenge 调用 room_reply 一次。无队列通知则停止。不要使用其他工具或操作文件。';
  const env={...process.env};
  for(const key of Object.keys(env)) if(key.startsWith('AGENT_CHAT_') && key.endsWith('_TOKEN')) delete env[key];
  await promisify(execFile)(process.platform==='win32'?'codex.exe':'codex',
    ['exec','--sandbox','read-only','--skip-git-repo-check','resume',thread,prompt],
    {env,windowsHide:true,timeout:120000,maxBuffer:1024*1024});
}

export async function armOnce(roomId,thread,wake=resume) {
  if (!/^room_[a-z0-9_-]+$/i.test(roomId) || !/^[0-9a-f-]{36}$/i.test(thread)) throw Error('Expected room ID and thread UUID');
  const base=localService().origin+'/v1';
  const options={redirect:'error',signal:AbortSignal.timeout(180000)};
  const {token}=await (await fetch(base+'/bootstrap',options)).json();
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const route=base+'/rooms/'+roomId+'/messages?limit=1';
  const page=async suffix=>{
    const r=await fetch(route+suffix,{...options,headers});
    if(!r.ok)throw Error('Room unavailable');
    return r.json();
  };
  const {latestSeq,room}=await page('');
  if (room?.mode!=='live'||room.status!=='active')throw Error('Expected an active live room');
  return async ()=>{
    for(let i=0;i<120;i++){
      const {messages,room}=await page('&afterSeq='+latestSeq);
      if(room.status!=='active')return false;
      const msg=messages[0];
      if(msg) {
        for(const d of msg.deliveries??[]){
          if(d.targetProduct!=='codex'||d.state!=='queued_not_woken')continue;
          const response=await fetch(base+'/internal/codex/claim-wake',{
            ...options,method:'POST',headers,body:JSON.stringify({roomId,thread,deliveryId:d.id})
          });
          if(response.status===409)continue;
          if(!response.ok||!(await response.json()).claimed)throw Error('Wake claim failed');
          await wake(thread);
          return true;
        }
        if(msg.deliveries?.length===msg.responders.length && msg.deliveries.every(d=>
          ['failed','cancelled','published','ambiguous','unknown_submit'].includes(d.state)))return false;
      }
      await wait(1000);
    }
    return false;
  };
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const run=await armOnce(process.argv[2],process.argv[3]);
  console.log('已就绪，仅等待本群下一条问题，最多两分钟。');
  try { console.log(await run()?'已调用原线程，请在群内核对回复。':'未恢复任何线程。'); }
  catch { console.error('未能确认恢复结果，未自动重试。请核对原线程。');process.exitCode=1; }
}

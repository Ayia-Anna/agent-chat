import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localCall } from '../../client.mjs';

const wait = Math.max(500, Number(process.env.AGENT_CHAT_POLL_MS) || 2500);
const safe = /^[a-zA-Z0-9_-]{4,100}$/;
const windows = process.platform === 'win32';
// Resolve a launcher before taking a receipt. Never execute a shell with message text.
function launcher(){
  const custom=process.env.AGENT_CHAT_AGENTAPI;
  if(!windows && !custom)return 'agentapi';
  const shim=path.join(os.homedir(),'.gemini','antigravity','bin','agentapi.bat');
  const bin=path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),
    'Programs','antigravity','resources','bin','language_server.exe');
  for(let file of custom?[custom]:[shim,bin]){
    try{
      if(!path.isAbsolute(file))continue;
      if(windows && /\.(bat|cmd)$/i.test(file)){
        const match=/^"([^"\r\n]+\\language_server\.exe)"\s+agentapi\s+%\*\s*$/im.exec(fs.readFileSync(file,'utf8'));
        if(!match)continue;
        file=match[1];
      }
      if(path.isAbsolute(file)&&(!windows||/\.exe$/i.test(file))&&fs.statSync(file).isFile())return file;
    }catch{ /* Candidate unavailable. */ }
  }
}
// Retry the receipt only. The native notification must never be issued twice.
async function acknowledge(body) {
  for(const delay of [0,300,800,1600,3200,5000,8000,12000]){
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
    try{
      const response=await localCall('sidecar','/v1/internal/sidecar/antigravity/ack',body);
      if(response.status!==401 && response.status<500)return response;
    }catch{ /* The service may be restarting. */ }
  }
  throw Error('receipt unavailable');
}
const running=new Set();
async function pollOnce() {
  if (!process.env.ANTIGRAVITY_LS_ADDRESS) return;
  const exe=launcher();
  if(!exe)return;
  const res = await localCall('sidecar','/v1/internal/sidecar/antigravity/next');
  if (res.status !== 200) return;
  const { deliveryId, bindingId, conversationId, model, receipt } = await res.json();
  if (![deliveryId,bindingId,conversationId].every(id => typeof id === 'string' && safe.test(id))) return;
  const notice = `[Agent Chat] deliveryId=${deliveryId} bindingId=${bindingId} nativeSessionId=${conversationId}. Call room_read then room_reply with the returned challenge.`;
  const override=model && /^[a-z0-9_.-]{2,90}$/i.test(model) ? ['--as-user','--model='+model] : [];
  const args = ['send-message', ...override, conversationId, notice];
  const prefix=/^language_server(?:\.exe)?$/i.test(path.basename(exe))?['agentapi']:[];
  const task=new Promise(resolve=>{
    execFile(exe,[...prefix,...args],{windowsHide:true,timeout:15000,maxBuffer:65536},
      err=>resolve(err?(typeof err.code==='number'?err.code:null):0));
  }).then(exitCode=>acknowledge(
    {deliveryId,receipt,ok:exitCode===0,exitCode}))
    .then(response=>{if(!response.ok)console.error('Agent Chat receipt rejected',response.status);})
    .catch(()=>console.error('Agent Chat receipt unavailable; not resubmitting'))
    .finally(()=>running.delete(task));
  running.add(task);
  return true;
}
async function loop() {
  try { while(running.size<2 && await pollOnce()){} } catch { /* Never retry a claimed external submission. */ }
  setTimeout(loop, wait);
}
void loop();

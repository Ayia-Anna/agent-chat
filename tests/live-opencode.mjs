// Explicit opt-in only. Starts a temporary v2 service and submits one real prompt.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {RoomStore,RoomScheduler,AdapterRegistry,openDatabase} from '../packages/server/src/index.ts';
if(process.argv[2]!=='--live') throw Error('Requires --live');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-oc-'));
const sock=net.createServer();
await new Promise(r=>sock.listen(0,'127.0.0.1',r));
const port=sock.address().port;
await new Promise(r=>sock.close(r));
const key=randomUUID(),base='http://127.0.0.1:'+port;
const env={...process.env,OPENCODE_SERVER_PASSWORD:key,OPENCODE_DB:path.join(tmp,'db.sqlite'),HOME:tmp,USERPROFILE:tmp,OPENCODE_DISABLE_AUTOUPDATE:'true'};
for(const k of ['DATA','CACHE','STATE','CONFIG']) env['XDG_'+k+'_HOME']=path.join(tmp,k);
env.OPENCODE_CONFIG=path.join(os.homedir(),'.config/opencode/opencode.json');
fs.writeFileSync(path.join(tmp,'opencode.json'),JSON.stringify({permission:'deny'}));
const exe=path.join(process.env.LOCALAPPDATA,'Programs/ai.opencode.desktop/resources/opencode-cli.exe');
const child=spawn(exe,['serve','--hostname','127.0.0.1','--port',String(port)],{cwd:tmp,env,windowsHide:true,stdio:'ignore'});
const auth='Basic '+Buffer.from('opencode:'+key).toString('base64');
async function request(route,body) {
  const res=await fetch(base+route,{redirect:'error',signal:AbortSignal.timeout(5000),headers:{Authorization:auth,'Content-Type':'application/json'},method:body?'POST':'GET',body:JSON.stringify(body)});
  if(!res.ok) throw Error(route+' HTTP '+res.status);
  return res.json();
}
const db=openDatabase(':memory:');
try {
  for(let i=0;i<50;i++){if(await request('/api/info').catch(()=>null))break;await wait(200)}
  const session=(await request('/api/session',{title:'Agent Chat one-shot smoke'})).data;
  const store=new RoomStore(db), adapters=new AdapterRegistry(), scheduler=new RoomScheduler(store,adapters);
  adapters.opencode.configure(base,auth);
  const s=(await adapters.opencode.discover()).find(b=>b.nativeSessionId===session.id);
  const binding=store.upsertBinding({...s,product:'opencode',origin:'original',displayName:'OC',isDemo:false});
  const roomId=store.createRoom({name:'test',projectName:'P',mode:'live'}).id;
  store.addMembersBatch(roomId,[{bindingId:binding.id}]);
  const member=store.listMembers(roomId,false).find(m=>m.bindingId);
  const m=scheduler.sendMessage({roomId,text:'Connectivity check. Reply only AC-OC-OK. No tools, no files.',mode:'mention',responderMemberIds:[member.memberId],confirmedPreview:true});
  if(!m.ok)throw Error(m.error);
  await scheduler.drain();
  const id=m.deliveries[0].id;
  let last='';
  for(let n=0;n<50;n++) {
    await wait(1500);
    await scheduler.pollOpenCode();
    const state=store.getDelivery(id).state;
    const entries=(await request('/api/session/'+session.id+'/message?order=desc&limit=100')).data;
    const summary=JSON.stringify(entries.map(e=>[e.type,e.id==='msg_'+id,e.finish,e.outcome,e.content?.map(c=>c.type)]));
    if(last!==summary)console.log(state,last=summary);
    if(state==='published'){
      await scheduler.pollOpenCode();
      const messages=store.listMessages(roomId);
      console.log('published',messages.length,'exact',messages[1]?.text.trim()==='AC-OC-OK');
      if(messages.length!==2 || messages[1]?.text.trim()!=='AC-OC-OK')process.exitCode=1;
      break;
    }
    if(['ambiguous','failed'].includes(state)||n===49)throw Error('no publication: '+state);
  }
} finally {
  db.close();
  if(child.exitCode===null){const exit=new Promise(r=>child.once('exit',r));child.kill();await exit}
  await fs.promises.rm(tmp,{recursive:true,force:true,maxRetries:8,retryDelay:300});
}


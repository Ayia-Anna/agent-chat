// Explicit opt-in, isolated service. Tests a real ephemeral CLI thread, not queue/wake.
import {spawn,spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {RoomStore,RoomScheduler,AdapterRegistry,AgentChatMcpHandler,openDatabase,createHttpServer} from '../packages/server/src/index.ts';
import {secureDirectory,writePrivate} from '../packages/server/src/credentials.ts';
const root=path.resolve(import.meta.dirname,'..');
const hook=path.join(root,'plugins/codex-agent-chat/hooks/correlate-hook.mjs');
if(process.argv[2]==='hook') {
  const mode=process.argv[3],dir=process.argv[4];
  const raw=fs.readFileSync(0,'utf8'),p=JSON.parse(raw);
  fs.appendFileSync(path.join(dir,'trace'),JSON.stringify({mode,tool:p.tool_name,keys:Object.keys(p),args:Object.keys(p.tool_input??{})})+'\n');
  if(mode==='start'){
    fs.writeFileSync(path.join(dir,'session'),p.session_id);
    for(let i=0;i<100;i++){
      if(fs.existsSync(path.join(dir,'request'))) break;
      await wait(50);
    }
    console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:fs.readFileSync(path.join(dir,'request'),'utf8')}}));
  } else {
    const result=spawnSync(process.execPath,[hook,mode],{windowsHide:true,input:raw,encoding:'utf8',
      env:{...process.env,AGENT_CHAT_SERVER_URL:fs.readFileSync(path.join(dir,'url'),'utf8'),AGENT_CHAT_CREDENTIAL_DIR:dir,AGENT_CHAT_HOOK_TOKEN:''}});
    process.stdout.write(result.stdout||'{}');
  }
  process.exit(0);
}
if(process.argv[2]!=='--live')throw Error('Requires --live');
for(const file of [path.join(os.homedir(),'.codex/hooks.json'),path.join(process.env.ProgramData,'OpenAI/Codex/hooks.json')]) {
  if(fs.existsSync(file))throw Error('Refusing unrelated hooks');
}
if(process.env.CODEX_HOME)throw Error('Use default CLI home');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-cx-'));
secureDirectory(dir);
const cwd=path.join(dir,'empty');
fs.mkdirSync(cwd);
const db=openDatabase(':memory:'),store=new RoomStore(db),adapters=new AdapterRegistry();
const scheduler=new RoomScheduler(store,adapters);
const app=createHttpServer(store,scheduler,adapters,new AgentChatMcpHandler(store,scheduler),{port:0});
const {url,port}=await app.listen();
writePrivate(path.join(dir,'service-'+port+'.json'),{hook:app.hookToken,mcp:app.mcpToken});
fs.writeFileSync(path.join(dir,'url'),url);
const args=['exec','--ignore-user-config','--skip-git-repo-check','--ephemeral','--no-read-memories','--no-subagents','--json','--sandbox','read-only','--effort','low','--dangerously-bypass-hook-trust'];
const quote=v=>JSON.stringify(v.replaceAll('\\','/'));
for(const [event,mode] of Object.entries({SessionStart:'start',UserPromptSubmit:'prompt',PreToolUse:'pre-tool',Stop:'stop'})){
  const cmd='node "'+import.meta.filename+'" hook '+mode+' "'+dir+'"';
  args.push('-c','hooks.'+event+'=[{hooks=[{type="command",command='+quote(cmd)+'}]}]');
}
args.push('-c','mcp_servers.agent_chat={enabled_tools=["room_read","room_reply"],tools={room_read={approval_mode="approve"},room_reply={approval_mode="approve"}},command='+quote(process.execPath)+',args=['+quote(path.join(root,'packages/server/src/cli.ts'))+',"mcp"],env={AGENT_CHAT_SERVER_URL="'+url+'",AGENT_CHAT_CREDENTIAL_DIR='+quote(dir)+'}}');
args.push('This is an authorized connectivity test. Use the three identifiers in SessionStart context to call agent_chat room_read once. If ok, call room_reply once with the same identifiers, the returned challenge and text AC-CODEX-OK. No other tools, files or commands. If IDs or tools missing reply MISSING, otherwise report only success or failure.');
const env={...process.env};
for(const key of Object.keys(env))if(key.startsWith('CODEX_')||key.startsWith('AGENT_CHAT_'))delete env[key];
const child=spawn('codex.exe',args,{cwd,env,windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:90000});
let err='',out='',roomId;
child.stderr.on('data',s=>err+=s);
child.stdout.on('data',s=>out+=s);
const timer=setInterval(()=>{
  if(roomId||!fs.existsSync(path.join(dir,'session')))return;
  const nativeSessionId=fs.readFileSync(path.join(dir,'session'),'utf8');
  if(!nativeSessionId)return;
  const binding=store.upsertBinding({product:'codex',nativeSessionId,surface:'codex-cli',projectPath:cwd,nativeTitle:'test',displayName:'CX',origin:'original',onlineState:'manual_collect',isDemo:false,capabilities:{discover:'list',deliver:'queue',wake:'unverified',reply:'explicit_mcp',stream:false,cancel:'manual',idempotentSend:false,toolIsolation:'host_policy'}});
  roomId=store.createRoom({name:'test',projectName:'P',mode:'live'}).id;
  store.addMembersBatch(roomId,[{bindingId:binding.id}]);
  const member=store.listMembers(roomId,false).find(m=>m.bindingId);
  // The real test prompt is already in this thread. Do not queue a second prompt.
  adapters.codex.submit=async()=>({state:'accepted'});
  const msg=scheduler.sendMessage({roomId,text:'Connectivity test: AC-CODEX-OK',mode:'mention',responderMemberIds:[member.memberId],confirmedPreview:true});
  fs.writeFileSync(path.join(dir,'request'),JSON.stringify({nativeSessionId,bindingId:binding.id,deliveryId:msg.deliveries[0].id}));
},40);
const code=await new Promise(r=>{child.once('close',r);child.on('error',e=>console.error(e.code))});
clearInterval(timer);
const events=out.trim().split('\n').map(s=>{try{return JSON.parse(s)}catch{return {}}});
const trace=fs.existsSync(path.join(dir,'trace'))?fs.readFileSync(path.join(dir,'trace'),'utf8').trim().split('\n').map(JSON.parse):[];
console.log('exit',code,events.map(e=>e.item?.tool||e.item?.type||e.type),trace.map(t=>[t.mode,t.tool,t.args]));
const evidence=db.prepare('SELECT tool_name FROM hook_evidence').all().map(r=>r.tool_name);
const messages=roomId?store.listMessages(roomId):[];
const exact=messages.length===2&&messages[1].text==='AC-CODEX-OK'&&
  evidence.includes('room_read')&&evidence.includes('room_reply')&&
  ['start','prompt','stop'].every(mode=>trace.some(t=>t.mode===mode));
console.log('verified',evidence,'published exact',exact);
if(!exact||code!==0){
  process.exitCode=1;
  for(const {item} of events) if(item?.tool) console.log(item.tool,item.status,item.result?.isError);
  console.log('pretool keys',trace.find(t=>t.mode==='pre-tool')?.keys);
  console.log('diagnostics',err.length,'stderr characters',events.filter(e=>e.type==='error').length,'error events');
}
await app.close();db.close();
fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});


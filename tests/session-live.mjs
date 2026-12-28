// Explicit opt-in for two real turns on an authorized account.
// Keeps the new native session and isolated workspace for manual inspection.
import {desktopConversationService} from '../packages/server/src/adapters/antigravity-host.ts';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {configureAccess} from '../packages/server/src/opencode-access.ts';
import {execFileSync,spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHttpServer,AgentChatMcpHandler,RoomStore,RoomScheduler,AdapterRegistry,openDatabase} from '../packages/server/src/index.ts';
import {inviteNewSession,newSessionOptions} from '../packages/server/src/session-invites.ts';

const [flag,product,binary,version,count='1']=process.argv.slice(2);
if(flag!=='--live'||!['antigravity','codex','opencode','deepseek-harness','kimi-code'].includes(product)||
   !binary||!path.isAbsolute(binary)||!version||!['0','1',...(['codex','antigravity'].includes(product)?['2']:[])].includes(count))
  throw Error('Requires --live PRODUCT ABSOLUTE_CLI_PATH EXACT_VERSION [ROOT_COUNT]');
const agy=product==='antigravity';
const verifyRoots=agy && count==='2' && process.env.AC_TEST_PROJECT_FILES==='1';
if(agy){
  assert.equal((await desktopConversationService())?.version,version);
}else assert.equal(execFileSync(product==='deepseek-harness'&&binary.endsWith('.js')?process.execPath:binary,
  product==='deepseek-harness'&&binary.endsWith('.js')?[binary,'--version']:['--version'],{encoding:'utf8',windowsHide:true,timeout:10000}).trim(),version);
const restart=process.argv[7];
const tmp=restart||fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'agent-chat-live-')));
if(restart) assert.ok(path.dirname(tmp)===fs.realpathSync.native(os.tmpdir())&&/^agent-chat-live-[a-zA-Z0-9]+$/.test(path.basename(tmp)));
if(!restart)console.error('Test directory:',path.basename(tmp));
const file=path.join(tmp,'state.db');
const folders=Array.from({length:Number(count)},(_,i)=>path.join(tmp,'work-'+i));
if(!restart)for(const dir of folders)fs.mkdirSync(dir);
const report={product,version,roots:folders.length,empty:'not run',firstRealTurn:'not run',multiTurnResume:'not run'};
function start(){
  const adapters=new AdapterRegistry(null,agy);
  if(product==='opencode'&&process.env.AC_TEST_LOCAL_PAIR==='1'){
    configureAccess(adapters.opencode,path.join(os.homedir(),'.agent-chat','private','opencode-43120.json'));
    assert.ok(adapters.opencode.access.configured);
  }else if(product==='opencode'){
    const url=new URL(process.env.AC_TEST_ENDPOINT);
    assert.equal(url.origin,process.env.AC_TEST_ENDPOINT);
    assert.equal(url.hostname,'127.0.0.1');
    assert.equal(url.protocol,'http:');
    const header=process.env.AC_TEST_AUTH;
    assert.ok(header);
    adapters.opencode.configure(url.origin,header);
  }
  const store=new RoomStore(openDatabase(file));
  store.setPreference('context',{auto:false,history:0,tokens:8192,dedup:true});
  store.setConnectorConfig(product,true,binary);
  const scheduler=new RoomScheduler(store,adapters);
  scheduler.reconcileOnStartup();
  return {store,adapters,scheduler};
}
const app=start();
let step=restart?'multiTurnResume':'empty';
const receipt=path.join(tmp,'test.json');
let server;
if(agy){
  const {hook,mcp,sidecar}=JSON.parse(fs.readFileSync(path.join(os.homedir(),'.agent-chat','private','service-43120.json'),'utf8'));
  assert.ok(hook&&mcp&&sidecar);
  server=createHttpServer(app.store,app.scheduler,app.adapters,new AgentChatMcpHandler(app.store,app.scheduler),
    {port:43120,hookToken:hook,mcpToken:mcp,sidecarToken:sidecar});
  await server.listen();
}
try{
  if(!restart){
    const projectName=folders.length?'Acceptance '+randomUUID().slice(0,8):'默认项目';
    if(folders.length)app.store.createProject('live',projectName,folders);
    const roomId=app.store.createRoom({mode:'live',projectName,name:'Acceptance'}).id;
    const base={product,folders,projectName,confirmUserNotification:agy,...app.store.workspaceIndex('live').projectVersions[projectName],
      title:'Agent Chat 验收 · '+product,requestId:randomUUID()};
    const invite=body=>inviteNewSession(app.store,app.adapters,roomId,{...base,...body});
    if((await newSessionOptions(app.store,app.adapters,roomId,product)).prepare)await invite({prepare:true});
    const {member}=await invite({model:process.env.AC_TEST_MODEL,effort:process.env.AC_TEST_EFFORT});
    assert.ok(member && !member.canWrite && !member.autoApprove?.length);
    assert.equal(app.store.listMessages(roomId).length,0);
    const token='AC-'+randomUUID().slice(0,8);
    if(verifyRoots){
      for(const [i,folder] of folders.entries()){
        fs.writeFileSync(path.join(folder,'project-proof.txt'),i===0?token.slice(0,7):token.slice(7));
      }
    }
    fs.writeFileSync(receipt,JSON.stringify({memberId:member.memberId,nativeKey:member.nativeSessionKey,roomId,token,product}));
  }
  const {memberId,nativeKey,roomId,token,product:original}=JSON.parse(fs.readFileSync(receipt,'utf8'));
  assert.equal(original,product);
  const member=app.store.getMember(memberId);
  assert.ok(member.nativeSessionKey===nativeKey);
  if(agy){
    const saved=app.store.db.prepare('SELECT project_id,roots FROM antigravity_session_projects WHERE binding_id=?').get(member.bindingId);
    assert.ok(saved && !!saved.project_id===!!folders.length);
    assert.deepEqual(JSON.parse(saved.roots),folders);
  }
  report.model=member.modelOverride||member.model;
  report.empty='pass';
  step=restart?'multiTurnResume':'firstRealTurn';
  const expected=restart?token+'-OK':token;
  const prompt=restart?'Repeat exactly your previous AC- code with -OK appended. No other text.':
    'Remember the test code '+token+'. Reply with only this exact code, no other text.';
  const text=verifyRoots && !restart
    ? 'In your two project roots work-0 and work-1, read only project-proof.txt in each with the file reader. Concatenate their contents in that order. Reply with only the resulting AC- code. No shell, writes, or other files.'
    : prompt+' Do not use tools or access files.';
  const sent=app.scheduler.sendMessage({roomId,mode:'mention',confirmedPreview:true,
    text,responderMemberIds:[memberId]});
  if(!sent.ok)throw new RangeError(sent.error);
  const id=sent.deliveries[0].id;
  if(restart||verifyRoots)assert.ok(!app.store.getDelivery(id).envelopeText.includes(token));
  await app.scheduler.drain();
  for(let n=0;n<90;n++){
    const state=app.store.getDelivery(id).state;
    if(['published','cancelled','ambiguous','failed','unknown_submit','waiting_approval'].includes(state))break;
    await wait(1200);
    await app.scheduler.pollNativeReplies();
  }
  const delivery=app.store.getDelivery(id);
  report.state=delivery.state;
  const output=app.store.listMessages(roomId).filter(m=>m.sourceDeliveryId===id);
  assert.equal(delivery.state,'published');
  assert.ok(output.length===1&&output[0].text.trim()===expected);
  assert.equal(app.store.listMessages(roomId).filter(m=>m.sourceDeliveryId).length,restart?2:1);
  report[step]='pass';
  if(restart)report.firstRealTurn='pass';
}catch(error){
  if(error instanceof RangeError)console.error(error.message.slice(0,160));
  else console.error(error.name,error.code||'',error.stack?.split('\n').find(x=>x.includes('session-live.mjs'))?.split('session-live.mjs').pop());
  report[step]='fail';
  process.exitCode=1;
}finally{
  if(server)await server.close();
  app.store.db.close();
}
if(!restart && report.firstRealTurn==='pass'){
  console.error('First turn passed. Restarting with group history disabled.');
  const child=spawnSync(process.execPath,[process.argv[1],flag,product,binary,version,count,tmp],{encoding:'utf8',windowsHide:true,timeout:240000});
  if(child.stderr)console.error(child.stderr.trim());
  report.multiTurnResume=child.status===0?'pass':'fail';
  if(child.status!==0){process.exitCode=1; console.error(child.stdout);}
}
console.log(JSON.stringify(report));

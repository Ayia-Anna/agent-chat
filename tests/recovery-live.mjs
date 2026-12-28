// Opt-in real account test. Two OS-level service restarts, one new native
// conversation, no existing chat DB, no retries of uncertain submissions.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {AgentChatMcpHandler,RoomStore,RoomScheduler,AdapterRegistry,openDatabase,createHttpServer} from '../packages/server/src/index.ts';
import {inviteNewSession,newSessionOptions} from '../packages/server/src/session-invites.ts';
import {configureAccess} from '../packages/server/src/opencode-access.ts';

const [flag,product,binary]=process.argv.slice(2);
assert.equal(flag,'--live');
assert.ok(['antigravity','opencode','codex','kimi-code','deepseek-harness'].includes(product));
const ag=product==='antigravity',oc=product==='opencode';
const root=process.env.AC_RECOVERY_ROOT || fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'agent-chat-restart-')));
assert.ok(path.dirname(root)===fs.realpathSync.native(os.tmpdir())&&/^agent-chat-restart-\w+$/.test(path.basename(root)));
const file=path.join(root,'test.sqlite');
const config=path.join(root,'test.json');
const privateDir=path.join(os.homedir(),'.agent-chat','private');
function registry(){
  const adapters=new AdapterRegistry(null,ag);
  if(oc)configureAccess(adapters.opencode,path.join(privateDir,'opencode-43120.json'));
  return adapters;
}
const stamp=(...a)=>console.log(new Date().toISOString().slice(11,23),product,...a);
async function service(step){
  const adapters=registry(),store=new RoomStore(openDatabase(file));
  store.setConnectorConfig(product,true,binary);
  const scheduler=new RoomScheduler(store,adapters,undefined,true);
  const mcp=new AgentChatMcpHandler(store,scheduler);
  const keys=ag?JSON.parse(fs.readFileSync(path.join(privateDir,'service-43120.json'),'utf8')):{};
  const server=createHttpServer(store,scheduler,adapters,mcp,
    {port:ag?43120:0,hookToken:keys.hook,mcpToken:keys.mcp,sidecarToken:keys.sidecar});
  await server.listen();
  scheduler.reconcileOnStartup();
  const folders=oc?[]:[root];
  if(!fs.existsSync(config)){
    const projectName=oc?'默认项目':'恢复验证 '+randomUUID().slice(0,6);
    if(folders.length)store.createProject('live',projectName,folders);
    const roomId=store.createRoom({mode:'live',projectName,name:'离线补收测试',budgetTotal:10}).id;
    const base={product,folders,projectName,confirmUserNotification:ag,...store.workspaceIndex('live').projectVersions[projectName],
      title:'离线恢复验证 '+product,requestId:randomUUID()};
    const invite=body=>inviteNewSession(store,adapters,roomId,{...base,...body});
    const options=await newSessionOptions(store,adapters,roomId,product);
    if(options.prepare)await invite({prepare:true});
    const {member}=await invite({model:process.env.AC_TEST_MODEL||(ag?'flash':undefined),effort:process.env.AC_TEST_EFFORT});
    fs.writeFileSync(config,JSON.stringify({roomId,memberId:member.memberId}));
    stamp('created',member.modelOverride||member.model||'default');
  }
  const test=JSON.parse(fs.readFileSync(config));
  const {memberId,roomId}=test;
  if(step==='send'){
    const token='AC-'+randomUUID().slice(0,10);
    const text='这是独立的消息恢复测试。请只回复以下校验码，不要解释，不要访问文件，不要运行命令。'+(ag?'请按通知使用 room_reply 回到群里。':'不要调用任何工具。')+'校验码为 '+token;
    const before=store.getRoom(roomId).budgetRemaining;
    const sent=scheduler.sendMessage({roomId,mode:'mention',confirmedPreview:true,text,responderMemberIds:[memberId]});
    assert.ok(sent.ok,sent.error);
    Object.assign(test,{token,id:sent.deliveries[0].id,before});
    fs.writeFileSync(config,JSON.stringify(test));
  }
  const {id,token,before}=test;
  const deadline=Date.now()+130000;
  let prev;
  while(Date.now()<deadline){
    if(ag)mcp.collectReplies(privateDir,43120);
    const d=store.getDelivery(id);
    const state=d.state+(d.recipientRead?'/read':'');
    if(state!==prev)stamp(step,state,d.errorText?.slice(0,95)||'');
    prev=state;
    assert.ok(!['failed','cancelled','ambiguous','unknown_submit'].includes(d.state));
    if(step==='send' && (ag?d.recipientRead:oc?d.state==='accepted':d.state==='running')){
      scheduler.detach();
      await server.close();
      await scheduler.drain();
      store.db.close();
      return;
    }
    if(d.state==='published'){
      assert.notEqual(step,'send','completed before shutdown');
      await scheduler.pollNativeReplies();
      const answers=store.listMessages(roomId).filter(m=>m.sourceDeliveryId===id);
      assert.equal(answers.length,1);
      assert.ok(answers[0].text.includes(token),'wrong verification code');
      assert.equal(d.attemptCount,1);
      assert.equal(store.getRoom(roomId).budgetRemaining,before-1);
      stamp('verified',id,'one reply, one attempt, one credit');
      scheduler.detach();await server.close();await scheduler.drain();store.db.close();
      return;
    }
    if(step!=='send')await scheduler.pollNativeReplies();
    await wait(step==='send'?25:600);
  }
  throw Error('timeout');
}
if(process.env.AC_RECOVERY_STEP){
  try {await service(process.env.AC_RECOVERY_STEP);process.exit(0)}
  catch(e){console.error(e.name,e.message.slice(0,160),e.stack.split('\n')[1]);process.exit(1)}
}
stamp(root);
async function stage(step){
  const proc=spawn(process.execPath,[process.argv[1],...process.argv.slice(2)],{stdio:'inherit',windowsHide:true,
    env:{...process.env,AC_RECOVERY_ROOT:root,AC_RECOVERY_STEP:step}});
  const [code]=await once(proc,'exit');
  assert.equal(code,0,step);
}
async function completed(){
  const db=new DatabaseSync(file,{readOnly:true});
  const {id}=JSON.parse(fs.readFileSync(config));
  const d=new RoomStore(db).getDelivery(id);
  assert.notEqual(d.state,'published');
  try{
    if(oc){
      const b=new RoomStore(db).getBinding(d.bindingId);
      const result=await registry().opencode.reconcile(b,id,d.nativeRequestId);
      if(result.state==='failed')throw Error('OpenCode native failure');
      return result.state==='candidate';
    }
    if(ag)return fs.existsSync(path.join(privateDir,'reply-43120-'+id+'.json'));
    const row=db.prepare('SELECT response FROM turn_jobs WHERE delivery_id=?').get(id);
    if(!row?.response)return false;
    const result=JSON.parse(row.response);
    assert.equal(result.state,'candidate',result.errorText);
    return true;
  }finally{db.close()}
}
for(const finished of [true,false]){
  await stage('send');
  stamp('service exited');
  if(finished){
    const end=Date.now()+135000;
    while(!await completed()){assert.ok(Date.now()<end,'no offline result');await wait(800)}
  }
  assert.equal(await completed(),finished);
  stamp('offline completion before restart:',finished);
  await stage('reopen');
  await wait(1800);
}
stamp('PASS both cases');

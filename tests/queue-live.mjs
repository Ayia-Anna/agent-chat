// Opt-in real account test. One new native
// conversation, no existing chat DB, no retries of uncertain submissions.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {AgentChatMcpHandler,RoomStore,RoomScheduler,AdapterRegistry,openDatabase,createHttpServer} from '../packages/server/src/index.ts';
import {inviteNewSession,newSessionOptions} from '../packages/server/src/session-invites.ts';
import {configureAccess} from '../packages/server/src/opencode-access.ts';

const [flag,product,binary]=process.argv.slice(2);
assert.equal(flag,'--live');
assert.ok(['antigravity','opencode','codex','kimi-code','deepseek-harness'].includes(product));
const ag=product==='antigravity',oc=product==='opencode';
const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'agent-chat-queue-')));
assert.ok(path.dirname(root)===fs.realpathSync.native(os.tmpdir())&&/^agent-chat-queue-\w+$/.test(path.basename(root)));
const file=path.join(root,'test.sqlite');
const privateDir=path.join(os.homedir(),'.agent-chat','private');
function registry(){
  const adapters=new AdapterRegistry(null,ag);
  if(oc)configureAccess(adapters.opencode,path.join(privateDir,'opencode-43120.json'));
  return adapters;
}
const stamp=(...a)=>console.log(new Date().toISOString().slice(11,23),product,...a);
async function service(){
  const adapters=registry(),store=new RoomStore(openDatabase(file));
  store.setConnectorConfig(product,true,binary);
  const scheduler=new RoomScheduler(store,adapters,undefined,true);
  const mcp=new AgentChatMcpHandler(store,scheduler);
  const keys=ag?JSON.parse(fs.readFileSync(path.join(privateDir,'service-43120.json'),'utf8')):{};
  const server=createHttpServer(store,scheduler,adapters,mcp,
    {port:ag?43120:0,hookToken:keys.hook,mcpToken:keys.mcp,sidecarToken:keys.sidecar});
  await server.listen();
  try {
    const folders=oc?[]:[root];
    const projectName=oc?'默认项目':'追加验证 '+randomUUID().slice(0,6);
    if(folders.length)store.createProject('live',projectName,folders);
    const roomId=store.createRoom({mode:'live',projectName,name:'排队与补充测试',budgetTotal:10}).id;
    const base={product,folders,projectName,confirmUserNotification:ag,...store.workspaceIndex('live').projectVersions[projectName],
      title:'排队与补充验证 '+product,requestId:randomUUID()};
    const invite=body=>inviteNewSession(store,adapters,roomId,{...base,...body});
    const options=await newSessionOptions(store,adapters,roomId,product);
    if(options.prepare)await invite({prepare:true});
    const {member}=await invite({model:process.env.AC_TEST_MODEL||(ag?'flash':undefined),effort:process.env.AC_TEST_EFFORT});
    stamp('created',member.modelOverride||member.model||'default');
    const {memberId}=member;
    stamp(root);
    const codex=product==='codex';
    const code=randomUUID().slice(0,6);
    const send=(text,deliveryMode='queue')=>{
      const sent=scheduler.sendMessage({roomId,mode:'mention',confirmedPreview:true,text,responderMemberIds:[memberId],deliveryMode,nativeOutput:codex});
      assert.ok(sent.ok,sent.error);
      return sent.deliveries[0].id;
    };
    const ids=[send('这是独立的群聊测试。'+(codex?'请在当前目录创建验证文件 marker.txt，内容为 '+code+'，然后':'不要访问文件或运行命令，')+
      '请只回复 START-'+code+'。'+(ag?'请按通知使用 room_reply 回到群里。':''))];
    const deadline=Date.now()+145000;
    let prev;
    while(Date.now()<deadline){
      if(ag)mcp.collectReplies(privateDir,43120);
      const ds=ids.map(id=>store.getDelivery(id));
      const states=ds.map(d=>d.state+(d.recipientRead?'/read':'')+' '+(d.errorText||'').slice(0,90)).join(' | ');
      if(states!==prev)stamp(states);
      prev=states;
      const d=ds[0];
      if(ids.length===1 && (ag?d.recipientRead:oc?d.state==='accepted':d.state==='running')){
        ids.push(send('这是排队的下一轮测试。仅回复 QUEUE-'+code+'。不用执行其他操作。'));
        ids.push(send('立即补充当前任务，保留原任务要求，最终回复中加上 EXTRA-'+code+'。','steer'));
      }
      if(ds.length===3 && ds.every(x=>x.state==='published') || ds.some(x=>['failed','ambiguous','cancelled','unknown_submit'].includes(x.state)))break;
      await scheduler.pollNativeReplies();
      await wait(ids.length>1?400:60);
    }
    const replies=store.listMessages(roomId).filter(m=>m.sourceDeliveryId);
    stamp(replies.map(m=>[ids.indexOf(m.sourceDeliveryId),m.text.slice(0,130)]),store.getRoom(roomId).budgetRemaining);
    assert.equal(store.getRoom(roomId).budgetRemaining,10-replies.length);
    assert.ok(replies.some(m=>m.text.includes('START-'+code)));
    assert.ok(replies.slice(0,-1).every(m=>!m.text.includes('QUEUE-'+code)));
    assert.equal(replies.at(-1)?.sourceDeliveryId,ids[1]);
    const ok=ids.length===3 && ids.every(id=>store.getDelivery(id).state==='published');
    const fileOK=!codex||fs.existsSync(path.join(root,'marker.txt'))&&fs.readFileSync(path.join(root,'marker.txt'),'utf8').includes(code);
    stamp('fileOK',fileOK);
    assert.ok(ok && fileOK && replies.some(m=>m.text.includes('EXTRA-'+code)) && replies.at(-1)?.text.includes('QUEUE-'+code));
  } finally {
    scheduler.detach();
    await server.close();
    await scheduler.drain();
    store.db.close();
  }
}
await service();
stamp('PASS');

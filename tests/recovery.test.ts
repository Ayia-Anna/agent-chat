import {test} from 'node:test';
import {collectCodexTurn} from '../packages/server/src/adapters/codex-rpc.ts';
import {encodeTurn,decodeTurn} from '../packages/server/src/turn-jobs.ts';
import {toolPath} from '../packages/server/src/attachments.ts';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {RoomStore,RoomScheduler,AdapterRegistry,AgentChatMcpHandler,openDatabase} from '../packages/server/src/index.ts';

function lifecycle(t:import('node:test').TestContext,product:'antigravity'|'deepseek-harness'|'opencode'){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ac-recovery-'));
  const open=()=>{
    const db=openDatabase(path.join(root,'chat.db')), store=new RoomStore(db), adapters=new AdapterRegistry();
    const scheduler=new RoomScheduler(store,adapters,undefined,true);
    const mcp=new AgentChatMcpHandler(store,scheduler);
    return {store,db,adapters,scheduler,mcp};
  };
  let app=open();
  const roomId=app.store.createRoom({name:'test',mode:'live',projectName:'',budgetTotal:6}).id;
  const binding=app.store.upsertBinding({product,surface:'test',nativeSessionId:'test',projectPath:root,
    nativeTitle:'test',displayName:'test',origin:'original',onlineState:'auto_reply',isDemo:false,
    capabilities:{discover:'pair',deliver:'sidecar',wake:'unverified',reply:'explicit_mcp',stream:false,
      cancel:'manual',idempotentSend:false,toolIsolation:'host_policy'}});
  app.store.addMembersBatch(roomId,[{bindingId:binding.id}]);
  const member=app.store.listMembers(roomId,false).find(m=>m.bindingId)!;
  const send=()=>app.scheduler.sendMessage({roomId,mode:'mention',text:'test',responderMemberIds:[member.memberId]}).deliveries![0].id;
  const close=async()=>{
    app.scheduler.detach();
    await app.scheduler.drain();
    app.db.close();
  };
  const reopen=()=>{
    app=open();
    app.scheduler.reconcileOnStartup();
    return app;
  };
  t.after(async()=>{
    if(app.db.isOpen)await close();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:180});
  });
  return {root,roomId,member,binding,app,send,close,reopen};
}

async function until(fn:()=>boolean){
  for(let n=0;n<180;n++){if(fn())return;await wait(80)}
  assert.fail('timed out waiting for worker');
}

for(const finished of [true,false])test('detached ACP turn finishes '+(finished?'before':'after')+' reopening, exactly once',async t=>{
  const {app,root,roomId,send,close,reopen}=lifecycle(t,'deepseek-harness');
  const bin=path.join(root,'@deepseek-ai/dsh/lib/bin.js');
  fs.mkdirSync(path.dirname(bin),{recursive:true});
  const gate=path.join(root,'finish');
  const calls=path.join(root,'calls');
  fs.writeFileSync(bin,`import {createInterface} from 'node:readline';
    import fs from 'node:fs';
    for await(const line of createInterface({input:process.stdin})){
      const {id,method}=JSON.parse(line);
      if(method==='session/prompt'){
        fs.appendFileSync(${JSON.stringify(calls)},'1');
        while(!fs.existsSync(${JSON.stringify(gate)}))await new Promise(r=>setTimeout(r,50));
        console.log(JSON.stringify({method:'session/update',params:{sessionId:'test',
          update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}}}));
      }
      console.log(JSON.stringify({id,result:id===1?{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}}:
        id===3?{stopReason:'end_turn'}:{}}));
    }`);
  app.store.setConnectorConfig('deepseek-harness',true,bin);
  t.after(()=>{if(fs.existsSync(root))fs.writeFileSync(gate,'')});
  const id=send();
  await until(()=>fs.existsSync(calls));
  assert.equal(app.store.getDelivery(id)?.state,'running');
  await close();
  if(finished){
    fs.writeFileSync(gate,'');
    const {DatabaseSync}=await import('node:sqlite');
    const observer=new DatabaseSync(path.join(root,'chat.db'),{readOnly:true});
    try{await until(()=>!!observer.prepare('SELECT response FROM turn_jobs').get()?.response)}
    finally{observer.close()}
  }
  const live=reopen();
  if(!finished){
    assert.equal(live.store.getDelivery(id)?.state,'running');
    fs.writeFileSync(gate,'');
    await until(()=>!!live.db.prepare('SELECT response FROM turn_jobs').get()?.response);
  }
  await live.scheduler.pollNativeReplies();
  await close();
  const restored=reopen();
  await restored.scheduler.pollNativeReplies();
  assert.equal(restored.store.getDelivery(id)?.state,'published');
  assert.equal(restored.store.getRoom(roomId)?.budgetRemaining,5);
  assert.deepEqual(restored.store.listMessages(roomId).map(m=>m.text),['test','ok']);
  assert.equal(restored.db.prepare('SELECT * FROM turn_jobs').get(),undefined);
  assert.equal(fs.readFileSync(calls,'utf8'),'1');
});

test('Antigravity offline reply needs actual MCP call, root hook and one unspent challenge',async t=>{
  const {app,root,roomId,send,close,reopen,binding,member}=lifecycle(t,'antigravity');
  const id=send();
  await app.scheduler.drain();
  const claim=app.store.claimSidecar()!;
  app.store.acknowledgeSidecar(id,claim.receipt,true,0);
  app.db.prepare('INSERT INTO reply_challenges VALUES (?,?)').run(id,'once');
  await close();
  const port=1;
  const args={deliveryId:id,bindingId:binding.id,nativeSessionId:binding.nativeSessionId,challenge:'once',text:'delayed'};
  const env={...process.env,AGENT_CHAT_CREDENTIAL_DIR:root,AGENT_CHAT_PORT:String(port)};
  fs.writeFileSync(path.join(root,'service-1.json'),JSON.stringify({mcp:'test',hook:'test'}));
  const post=()=>JSON.parse(execFileSync(process.execPath,['packages/server/src/cli.ts','mcp'],{env,windowsHide:true,
    input:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'room_reply',arguments:args}})+'\n',encoding:'utf8'}));
  const grant=(rootConversationId:string)=>execFileSync(process.execPath,['plugins/antigravity-agent-chat/hooks/correlate-hook.mjs','pre-tool'],
    {env,windowsHide:true,input:JSON.stringify({conversationId:binding.nativeSessionId,rootConversationId,
      toolCall:{name:'mcp_agent_chat_room_reply',args}})});
  grant('other');
  assert.ok(post().error);
  grant('test');
  const file=path.join(root,'reply-1-'+id+'.json');
  assert.equal(fs.existsSync(file),false);
  assert.ok(JSON.parse(post().result.content[0].text).queued);
  const raw=fs.readFileSync(file,'utf8');
  const live=reopen();
  const drain=()=>live.mcp.collectReplies(root,port);
  const wrong=JSON.parse(raw);wrong.args.challenge='wrong';
  fs.writeFileSync(file,JSON.stringify(wrong));
  drain();
  assert.equal(live.store.listMessages(roomId).length,1);
  fs.writeFileSync(file,raw);
  live.scheduler.pauseRoom(roomId);
  drain();
  assert.equal(live.store.listMessages(roomId).length,1);
  live.scheduler.resumeRoom(roomId);
  drain();
  fs.writeFileSync(file,raw);
  drain();
  assert.equal(fs.existsSync(file),false);
  assert.equal(live.store.listMessages(roomId).length,2);
  const m=live.store.listMessages(roomId)[1];
  assert.equal(m.text,'delayed');assert.equal(m.fromMemberId,member.memberId);
  assert.equal(m.sourceDeliveryId,id);
  assert.equal(live.store.getRoom(roomId)?.budgetRemaining,5);
});

test('old auto-timeout is recoverable but a manual stop stays final',async t=>{
  const {app,roomId,send,close,reopen}=lifecycle(t,'opencode');
  app.adapters.opencode.submit=async input=>({state:'accepted',nativeRequestId:'msg_'+input.deliveryId});
  const id=send();
  await app.scheduler.drain();
  const other=send();
  await app.scheduler.drain();
  app.scheduler.review(roomId,other,false);
  app.db.exec("UPDATE deliveries SET created_at='2020-01-01T00:00:00.000Z'");
  app.db.prepare("UPDATE deliveries SET state='ambiguous',error_text='超过 30 分钟未确认原会话回答，请核对原会话' WHERE id=?").run(id);
  await close();
  const live=reopen();
  let polls=0;
  live.adapters.opencode.reconcile=async(_,delivery)=>{
    assert.equal(delivery,id);polls++;
    return polls===1?{state:'running'}:{state:'candidate',replyText:'done'};
  };
  await live.scheduler.pollNativeReplies();
  assert.equal(live.store.getDelivery(id)?.state,'running');
  await live.scheduler.pollNativeReplies();
  await live.scheduler.pollNativeReplies();
  assert.equal(polls,2);
  assert.equal(live.store.getDelivery(id)?.state,'published');
  assert.equal(live.store.getDelivery(other)?.state,'cancelled');
  assert.equal(live.store.getRoom(roomId)?.budgetRemaining,4);
});

test('detached turns keep project file origins without exposing them in normal uploads',()=>{
  const upload={name:'guide.md',data:'b2s=',[toolPath]:'docs/guide.md'};
  const result=decodeTurn(encodeTurn({state:'candidate',uploads:[upload]}));
  assert.equal(result.uploads![0][toolPath],'docs/guide.md');
  assert.equal(JSON.stringify(result.uploads),JSON.stringify([upload]));
});

test('Codex recovery hydrates the exact older page and ignores newer replies',async()=>{
  const calls:unknown[]=[];
  const result=await collectCodexTurn({
    async call<T>(method:string,params:Record<string,unknown>){
      assert.equal(method,'thread/turns/list');
      calls.push([params.cursor,params.itemsView]);
      const id=params.cursor?'expected':'wrong';
      const items=[{type:'userMessage',clientId:id},
        {type:'agentMessage',phase:'final_answer',text:params.itemsView==='full'?id:'preview'}];
      return {data:[{id,status:'completed',items}],nextCursor:params.cursor?null:'older'} as T;
    },
  },'thread','expected');
  assert.equal(result.immediateReplyText,'expected');
  assert.deepEqual(calls,[[undefined,'summary'],['older','summary'],['older','full']]);
});

test('OpenCode recovers an answer split across history pages',async t=>{
  const {app,binding}=lifecycle(t,'opencode');
  const calls:string[]=[];
  t.mock.method(globalThis,'fetch',async(url:string)=>{
    const u=new URL(url);
    if(u.pathname.endsWith('/inbox'))return Response.json([]);
    calls.push(u.search);
    if(!u.searchParams.has('cursor'))return Response.json({data:[{type:'idle',outcome:'succeeded'}],cursor:{next:'earlier+'}});
    return Response.json({data:[{type:'assistant',finish:'stop',time:{completed:1},
      content:[{type:'text',text:'answer'}]},{type:'user',id:'msg_original'}]});
  });
  const result=await app.adapters.opencode.reconcile(binding,'original','msg_original');
  assert.equal(result.replyText,'answer');
  assert.deepEqual(calls,['?order=desc&limit=100','?cursor=earlier%2B&limit=100']);
});

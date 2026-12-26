import assert from 'node:assert/strict';
import test from 'node:test';
import {matchCodexTurn} from '../packages/server/src/adapters/codex-rpc.ts';
import {openDatabase, RoomStore, AdapterRegistry, RoomScheduler} from '../packages/server/src/index.ts';

const id='agent-chat-del_test';
const user={type:'userMessage',clientId:id};
const answer={type:'agentMessage',phase:'final_answer',text:'public'};
const turn={id:'turn-a',status:'completed',items:[user,
  {type:'reasoning',text:'private'},{type:'agentMessage',phase:'commentary',text:'interim'},answer]};

test('Desktop writer: interrupted without an end timestamp is still open',()=>{
  for(const items of [[user],[user,answer]]) {
    const transient={...turn,status:'interrupted',completedAt:null,items};
    assert.equal(matchCodexTurn([transient],id).state,'running');
    assert.equal(matchCodexTurn([{...transient,completedAt:123}],id).state,'failed');
  }
  assert.deepEqual(matchCodexTurn([turn],id),{state:'candidate',nativeTurnId:'turn-a',immediateReplyText:'public'});
});

test('Codex ignores private history, foreign turns, mixed prompts and multiple final answers',()=>{
  const foreign={...turn,id:'other',items:[{type:'userMessage',clientId:'foreign'},{...answer,text:'foreign'}]};
  assert.equal(matchCodexTurn([foreign],id).state,'running');
  assert.equal(matchCodexTurn([foreign,turn],id).immediateReplyText,'public');
  assert.equal(matchCodexTurn([turn],id,'not-this-turn').state,'ambiguous');
  for (const items of [[user,answer,answer],[user,foreign.items[0],answer],[user,{...answer,phase:'partial_answer'}]]) {
    assert.equal(matchCodexTurn([{...turn,items}],id).state,'ambiguous');
  }
  assert.equal(matchCodexTurn([turn,turn],id).state,'ambiguous');
});

test('Crash during Codex turn recovers the exact native delivery without resending',async t=>{
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  const store=new RoomStore(db),adapters=new AdapterRegistry(),scheduler=new RoomScheduler(store,adapters);
  const binding=store.upsertBinding({product:'codex',surface:'codex-desktop',nativeSessionId:'fixture',
    projectPath:'E:/test',nativeTitle:'fixture',displayName:'cx',origin:'original',onlineState:'auto_reply',isDemo:false,
    capabilities:{discover:'list',deliver:'app_server',wake:'verified',reply:'native_turn',stream:false,cancel:'protocol',idempotentSend:false,toolIsolation:'host_policy'}});
  const roomId=store.createRoom({name:'test',projectName:'P',mode:'live'}).id;
  store.addMembersBatch(roomId,[{bindingId:binding.id}]);
  const member=store.listMembers(roomId,false).find(m=>m.bindingId)!;
  let calls=0;
  adapters.codex.submit=async input=>{
    calls++;
    input.onRunning?.('native');
    return {state:'running',nativeTurnId:'native',nativeRequestId:'agent-chat-'+input.deliveryId};
  };
  const m=scheduler.sendMessage({roomId,text:'test',mode:'mention',responderMemberIds:[member.memberId],confirmedPreview:true});
  await scheduler.drain();
  const deliveryId=m.deliveries![0].id;
  assert.equal(scheduler.reconcileOnStartup().markedUnknown,1);
  adapters.codex.reconcile=async (b,d,r)=>{
    assert.equal(b.id,binding.id);
    assert.equal(r,'agent-chat-'+deliveryId);
    assert.equal(d,deliveryId);
    return {state:'candidate',nativeTurnId:'native',replyText:'recovered'};
  };
  await scheduler.pollNativeReplies();
  await scheduler.pollNativeReplies();
  assert.equal(calls,1);
  assert.deepEqual(store.listMessages(roomId).map(m=>m.text),['test','recovered']);
  assert.equal(store.getDelivery(deliveryId)?.nativeTurnId,'native');
});


import {currentThread} from '../packages/server/src/adapters/codex-rpc.ts';
import {classifyQueueResult} from '../packages/server/src/adapters/codex.ts';

test('T01 T04 require current account and original project, reject missing capabilities, never requeue on warning',async()=>{
  const client={async call<T>(method:string,args:Record<string,unknown>){
    assert.equal(method,'thread/list');assert.equal(args.currentAccountOnly,true);
    return (args.cursor?{data:[{id:'a',cwd:'E:/Repo'},{id:'child',parentThreadId:'a'}]}:{data:[],nextCursor:'next'}) as T;
  }};
  assert.equal(await currentThread(client,'a','E:/Repo'),true);
  assert.equal(await currentThread(client,'a','E:/Other'),false);
  assert.equal(await currentThread(client,'child'),false);
  assert.equal(await currentThread(client,'missing'),false);
  await assert.rejects(currentThread({call:async()=>{throw Error('unsupported')}},'a'));
  const result=classifyQueueResult({status:0,stdout:'',stderr:'message was queued, but could not resume thread abc-123: start a local daemon'},'one');
  assert.equal(result.state,'queued_not_woken');
});

import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {codexOutputs,openOutputs,Outputs} from '../packages/server/src/outputs.ts';
import {RoomStore,RoomScheduler,AdapterRegistry,AgentChatMcpHandler,openDatabase,seedDemoWorkspace} from '../packages/server/src/index.ts';
import {matchAnswer,OpenCodeAdapter} from '../packages/server/src/adapters/opencode.ts';

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
test('Codex images and added file bodies, no edits, incomplete items or arbitrary local paths',async()=>{
  const result=await codexOutputs([
    {type:'imageGeneration',id:'a',status:'completed'},
    {type:'imageGeneration',id:'b',status:'failed'},
    {type:'fileChange',status:'completed',changes:[
      {kind:{type:'add'},path:'C:\\test\\sample.txt',diff:'new'},
      {kind:{type:'update'},path:'existing',diff:'private'}
    ]}],'see C:\\secret',async id=>{assert.equal(id,'a');return png});
  assert.deepEqual(result.uploads,[{name:'codex-1.png',data:png},{name:'sample.txt',data:'bmV3'}]);
  assert.equal(result.body,'see C:\\secret');
});

test('OpenCode bounded media and completed writes, excluding tool reads, links and foreign answers',async()=>{
  const hash='a'.repeat(64);
  let reads=0;
  const result=await openOutputs([
    {type:'tool',name:'read',state:{status:'completed',content:[{type:'file',uri:'media:'+hash}]}},
    {type:'tool',name:'write',state:{status:'completed',input:{filePath:'file.txt',content:'abc'}}},
    {type:'tool',name:'generate_image',state:{status:'completed',content:[
      {type:'file',uri:'media:'+hash,name:'real.png'},
      {type:'file',uri:'https://example.invalid/file'}]}}
  ],'done',async h=>{reads++;assert.equal(h,hash);return new Response(Buffer.from(png,'base64'))});
  assert.equal(reads,1);
  assert.deepEqual(result.uploads,[{name:'file.txt',data:'YWJj'},{name:'real.png',data:png}]);
  assert.equal(matchAnswer([{type:'user',id:'different'},{type:'user',id:'wanted'}],'wanted').state,'ambiguous');
});
test('OpenCode respects the native switch for host media and never publishes write arguments',async t=>{
  const adapter=new OpenCodeAdapter({baseUrl:'http://localhost'});
  const binding={nativeSessionId:'fixture'} as import('@agent-chat/shared').BindingRecord;
  const entries=[
    {type:'idle',outcome:'succeeded'},
    {type:'assistant',finish:'stop',time:{completed:1},content:[
      {type:'tool',name:'write',state:{status:'completed',input:{path:'secret.txt',content:'private'}}},
      {type:'tool',name:'generate_image',state:{status:'completed',content:[
        {type:'file',uri:'data:image/png;base64,'+png,name:'cover.png'}]}},
      {type:'text',text:'done'}]},
    {type:'user',id:'msg_one'}];
  t.mock.method(globalThis,'fetch',async (url:string)=>Response.json({data:url.endsWith('/inbox')?[]:entries}));
  const on=await adapter.reconcile(binding,'one','msg_one',true);
  assert.deepEqual(on.uploads,[{name:'cover.png',data:png}]);
  const off=await adapter.reconcile(binding,'one','msg_one',false);
  assert.equal(off.replyText,'done');
  assert.deepEqual(off.uploads,[]);
});

test('output envelope never consumes an unsafe file name and omits base64 in the room',()=>{
  const pack=new Outputs();
  const {body,uploads}=pack.finish('result\n<ac-file name="pic.png" encoding="base64">\n'+png+'\n</ac-file>\n<ac-file name="../secret" encoding="utf8">\nx\n</ac-file>');
  assert.equal(body.includes(png),false);
  assert.equal(uploads.length,1);
  assert.equal(pack.skipped,true);
});

test('seat settings enforce tool and export decisions even for direct MCP calls',async t=>{
  const db=openDatabase(':memory:'),store=new RoomStore(db);
  t.after(()=>db.close());
  seedDemoWorkspace(store);
  const scheduler=new RoomScheduler(store,new AdapterRegistry()),mcp=new AgentChatMcpHandler(store,scheduler);
  const roomId='room_demo_mat';
  const seat=store.listMembers(roomId,false).find(m=>m.bindingId)!;
  const binding=store.getBinding(seat.bindingId!)!;
  const args={bindingId:binding.id,nativeSessionId:binding.nativeSessionId,roomId};
  const artifactId=store.createArtifact(roomId,[seat.memberId],'test','abc');
  assert.equal(mcp.callTool('room_read_artifact',{...args,artifactId}).ok,true);
  store.updateMember(roomId,seat.memberId,{toolScope:'reply',allowExports:false,avatar:'hex'});
  assert.throws(()=>store.updateMember(roomId,seat.memberId,{avatar:'data:image/svg+xml,xxx'}));
  assert.equal(store.getMember(seat.memberId)?.avatar,'hex');
  assert.equal(mcp.callTool('room_read_artifact',{...args,artifactId}).ok,false);
  assert.match(String(mcp.callTool('room_ask',{...args,question:'?' }).error),/无权/);
  const sent=scheduler.sendMessage({roomId,text:'check',mode:'mention',responderMemberIds:[seat.memberId]});
  const result=store.publishDeliveryReply(sent.deliveries![0].id,'ok',[],[{name:'x.png',data:png}]);
  assert.equal(result.message?.attachments,undefined);
  assert.match(result.message!.text,/禁用附件/);
  await scheduler.drain();
});

test('Codex add: decode complete new-file hunks only, preserve literal plus signs',async()=>{
  const changes=['--- /dev/null\n+++ b/a\n@@ -0,0 +1,2 @@\n+first\n++second\n',
    '@@ -0,0 +1 @@\n+value\n\\ No newline at end of file\n',
    '+1\n+2', '@@ -0,0 +1,2 @@\n+truncated'].map((diff,i)=>({kind:{type:'add'},path:i+'.txt',diff}));
  const result=await codexOutputs([{type:'fileChange',status:'completed',changes}],'ok',async()=> '');
  assert.deepEqual(result.uploads.map(f=>Buffer.from(f.data,'base64').toString()),['first\n+second\n','value','+1\n+2']);
});

test('temporary document-analysis helpers are not deliverables; explicit exports are preserved',async()=>{
 const helper=path.join(tmpdir(),'opencode','inspect_t34.py');
 const result=await openOutputs([
   {type:'tool',name:'write',state:{status:'completed',input:{path:helper,content:'intermediate'},content:[{type:'file',uri:'data:text/plain;base64,YWJj'}]}},
   {type:'tool',name:'write',state:{status:'completed',input:{filePath:tmpdir()+'-reports/result.csv',content:'summary'}}},
 ],'done\n<ac-file name="selected.txt" encoding="utf8">\nselected\n</ac-file>',async()=>{throw Error('unexpected media request')});
 assert.deepEqual(result.uploads.map(f=>f.name),['result.csv','selected.txt']);
 assert.equal(result.body,'done');
 const cx=await codexOutputs([{type:'fileChange',status:'completed',changes:[
   {kind:{type:'add'},path:helper,diff:'helper'},
   {kind:{type:'add'},path:'reports/result.csv',diff:'ok'}
 ]}],'done',async()=> '');
 assert.deepEqual(cx.uploads.map(f=>f.name),['result.csv']);
});

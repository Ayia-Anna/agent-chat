import test from 'node:test';
import assert from 'node:assert/strict';
import {RoomStore,RoomScheduler,AdapterRegistry,AgentChatMcpHandler,openDatabase,createHttpServer,seedDemoWorkspace} from '../packages/server/src/index.ts';
import {decodeFiles,forAdapter} from '../packages/server/src/attachments.ts';
import {memberProfile} from '../packages/server/src/profiles.ts';

test('projects preserve empty groups, canonical names and mode boundaries',t=>{
  const db=openDatabase(':memory:'), store=new RoomStore(db);
  t.after(()=>db.close());
  assert.equal(store.createProject('demo','First',['E:/test']),true);
  assert.equal(store.createProject('demo','first',['E:/other']),false);
  assert.deepEqual(store.listProjects('demo'),['默认项目','First']);
  assert.deepEqual(store.listProjects('live'),['默认项目']);
  assert.equal(store.createRoom({mode:'demo',name:'one',projectName:'FIRST'}).projectName,'First');
  assert.equal(store.createRoom({mode:'live',name:'two',projectName:''}).projectName,'默认项目');
  assert.throws(()=>store.createProject('live','a'.repeat(49),[process.cwd()]));
});

test('attachment metadata, authorization, retries and provider boundaries',async t=>{
  const db=openDatabase(':memory:'), store=new RoomStore(db), adapters=new AdapterRegistry();
  const scheduler=new RoomScheduler(store,adapters);
  const app=createHttpServer(store,scheduler,adapters,new AgentChatMcpHandler(store,scheduler),{port:0});
  const {url}=await app.listen();
  t.after(async()=>{await app.close();db.close()});
  const roomId=store.createRoom({mode:'demo',name:'one',projectName:''}).id;
  const attachments=[{name:'img.png',data:'iVBORw0KGgo='},{name:'x.png',data:'SGVsbG8='}];
  const input={roomId,mode:'post_only' as const,text:'',attachments,idempotencyKey:'file'};
  const msg=scheduler.sendMessage(input).message!;
  assert.equal(msg.attachments?.[1].mime,'application/octet-stream');
  assert.equal(JSON.stringify(msg).includes(attachments[0].data),false);
  assert.equal(scheduler.sendMessage(input).message?.id,msg.id);
  assert.equal(scheduler.sendMessage({...input,attachments:[attachments[1]]}).ok,false);
  assert.equal(forAdapter(db,msg.id,'codex').length,1);
  assert.deepEqual(forAdapter(db,msg.id,'opencode'),[
    {name:'img.png',uri:'data:image/png;base64,iVBORw0KGgo='},
    {name:'x.png',uri:'data:application/octet-stream;base64,SGVsbG8='}
  ]);
  assert.deepEqual(forAdapter(db,msg.id,'antigravity'),[]);
  const route=url+'/v1/files/'+msg.attachments![1].id;
  assert.equal((await fetch(route)).status,401);
  assert.equal((await fetch(route,{headers:{Authorization:'Bearer '+app.mcpToken}})).status,401);
  const file=await fetch(route,{headers:{Authorization:'Bearer '+app.bearerToken}});
  assert.equal(await file.text(),'Hello');
  assert.throws(()=>decodeFiles([{name:'../escape',data:'AAAA'}]));
  assert.throws(()=>decodeFiles(Array(7).fill(attachments[0])));
  assert.throws(()=>decodeFiles([{name:'bad',data:'%bad'}]));
});

test('model choice is seat scoped, validated and reversible',async t=>{
  const db=openDatabase(':memory:'), store=new RoomStore(db), adapters=new AdapterRegistry();
  t.after(()=>db.close());
  seedDemoWorkspace(store);
  const seat=store.listMembers('room_demo_mat',false).find(m=>m.bindingId)!;
  const read=(body?:object)=>memberProfile(store,adapters,seat.roomId,seat.memberId,body as Record<string,unknown>);
  const {options}=await read();
  const model=options[0].id;
  await assert.rejects(read({model,effort:'unsupported'}));
  await assert.rejects(memberProfile(store,adapters,'other',seat.memberId,{model}));
  assert.equal((await read({model,effort:'high'})).member?.effortOverride,'high');
  assert.equal((await read({model:''})).member?.modelOverride,undefined);
});

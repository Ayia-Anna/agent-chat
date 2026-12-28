import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoomJournal } from '../packages/server/src/journal.ts';
import { RoomStore, RoomScheduler, AdapterRegistry, AgentChatMcpHandler, openDatabase,
  createHttpServer, seedDemoWorkspace } from '../packages/server/src/index.ts';
import { initSchema } from '../packages/server/src/db.ts';

test('sidebar uses message activity across projects, with independent persistent pins', t => {
  const db=openDatabase(':memory:'), store=new RoomStore(db);
  t.after(()=>db.close());
  const scheduler=new RoomScheduler(store,new AdapterRegistry());
  store.createProject('live','A',[process.cwd()]);
  store.createProject('live','B',[tmpdir()]);
  const room=(projectName:string,name:string)=>store.createRoom({projectName,name}).id;
  const a=room('A','a'), b=room('B','b'), c=room('A','c');
  const say=(roomId:string)=>assert.ok(scheduler.sendMessage({mode:'post_only',roomId,text:'消息'}).ok);
  const index=()=>store.workspaceIndex('live');
  const order=()=>index().rooms.filter(r=>r.projectName==='A').map(r=>r.id);
  say(a);say(b);say(c);
  // Include timestamp ties, as can happen in streamed or batched replies.
  db.exec("UPDATE messages SET created_at='2020-01-01T00:00:00.000Z'");
  assert.deepEqual(order(),[c,a]);
  assert.deepEqual(index().projects,['A','B','默认项目']);
  store.editRoom(a,'live',{pinned:true});
  store.editProject('live','默认项目',{pinned:true});
  say(b);
  store.updateRoom(c,{budgetTotal:25});
  store.editRoom(c,'live',{name:'another'});
  assert.deepEqual(index().projects,['默认项目','B','A']);
  assert.deepEqual(order(),[a,c]);
  initSchema(db);
  assert.deepEqual(index().pinnedProjects,['默认项目']);
  assert.deepEqual(order(),[a,c]);
  store.editRoom(a,'live',{pinned:false});
  store.editProject('live','默认项目',{pinned:false});
  assert.deepEqual(order(),[c,a]);
  assert.deepEqual(index().projects,['B','A','默认项目']);
  store.editRoom(b,'live',{projectName:'a'});
  assert.equal(index().rooms[0].projectName,'A');
  assert.deepEqual(index().projects,['A','默认项目','B']);
  assert.equal(index().rooms[0].messageCount,2);
  assert.equal(store.getLatestSeq(b),2);
});

test('project & room operations validate workspace, preserve members on move, protect default and remove only the selected room', async t=>{
  const db=openDatabase(':memory:'), store=new RoomStore(db), adapters=new AdapterRegistry();
  const scheduler=new RoomScheduler(store,adapters);
  const app=createHttpServer(store,scheduler,adapters,new AgentChatMcpHandler(store,scheduler),{port:0});
  const {url}=await app.listen();
  t.after(async()=>{await app.close();db.close()});
  seedDemoWorkspace(store);
  const id='room_demo_mat', endpoint='/v1/rooms/'+id;
  const before=store.listMembers(id,false);
  store.createProject('live','星港计划',[process.cwd()]);
  const live=store.createRoom({projectName:'星港计划',name:'live'});
  const mutate=async(path:string,body:object,method='PATCH',status=200)=>{
    const res=await fetch(url+path,{method,headers:{Authorization:'Bearer '+app.bearerToken,'Content-Type':'application/json'},body:JSON.stringify({mode:'demo',...(path==='/v1/projects'?store.workspaceIndex('demo').projectVersions[(body as {name:string}).name]:{}),...body})});
    assert.equal(res.status,status,await res.text());
  };
  await mutate('/v1/projects',{name:'默认项目'},'DELETE',400);
  await mutate('/v1/projects',{name:'默认项目',newName:'abc'},'PATCH',400);
  await mutate('/v1/projects',{name:'星港计划',newName:'默认项目'},'PATCH',400);
  await mutate('/v1/projects',{name:'星港计划',pinned:true});
  await mutate('/v1/projects',{name:'星港计划',newName:'工作 / 项目'});
  assert.deepEqual(store.workspaceIndex('demo').pinnedProjects,['工作 / 项目']);
  assert.equal(store.getRoom(live.id)?.projectName,'星港计划');
  assert.equal(store.getRoom(id)?.projectName,'工作 / 项目');
  await mutate(endpoint,{projectName:'星港计划'},'PATCH',400);
  await mutate(endpoint,{name:'   '},'PATCH',400);
  await mutate(endpoint,{mode:'live'},'DELETE',400);
  await mutate(endpoint,{name:'改名群'});
  await mutate(endpoint,{pinned:true});
  await mutate(endpoint,{projectName:'默认项目'});
  assert.equal(store.getRoom(id)?.name,'改名群');
  assert.deepEqual(store.listMembers(id,false),before);
  await mutate('/v1/projects',{name:'工作 / 项目'},'DELETE');
  assert.ok(store.listRooms('demo').every(r=>r.projectName==='默认项目'));
  assert.equal(store.getLatestSeq('room_demo_render'),4);
  assert.equal(store.workspaceIndex('demo').rooms[0].id,id);
  assert.ok(scheduler.sendMessage({roomId:id,text:'可删除消息',mode:'post_only'}).ok);
  const target = before.find(member => member.bindingId)!;
  assert.ok(scheduler.sendMessage({roomId:id,text:'在途消息',mode:'mention',responderMemberIds:[target.memberId]}).ok);
  assert.throws(() => store.deleteRoom(id,'demo'), /先停止讨论/);
  await scheduler.drain();
  assert.equal(store.getLatestSeq(id),3);
  await mutate(endpoint,{},'DELETE');
  assert.equal(store.getRoom(id),null);
  assert.equal(store.getLatestSeq(id),0);
  assert.equal(store.listMembers(id,false).length,0);
  await mutate('/v1/rooms/room_demo_render',{},'DELETE',400);
  assert.ok(store.getRoom('room_demo_render'));
  db.exec("UPDATE approvals SET status='denied' WHERE room_id='room_demo_render'");
  await mutate('/v1/rooms/room_demo_render',{},'DELETE');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(store.listRooms('demo').length,1);
  store.deleteRoom(store.listRooms('demo')[0].id,'demo');
  seedDemoWorkspace(store);
  assert.equal(store.listRooms('demo').length,0);
  store.resetDemoData();
  seedDemoWorkspace(store);
  assert.equal(store.listRooms('demo').length,3);
  const ids = store.listRooms('demo').map(r=>r.id);
  const deleteAll = (deleteRoomIds:unknown,status=400) =>
    mutate('/v1/projects',{name:'星港计划',deleteRoomIds},'DELETE',status);
  await deleteAll(true);
  await deleteAll([ids[0],ids[0],ids[1]]);
  await deleteAll([live.id,ids[0],ids[1]]);
  await deleteAll(ids); // seeded approval
  assert.equal(store.getLatestSeq('room_demo_render'),4);
  assert.equal(store.listRooms('demo').length,3);
  db.exec("UPDATE approvals SET status='denied' WHERE status='pending'");
  const extra=store.createRoom({mode:'demo',projectName:'星港计划',name:'新增群'});
  await deleteAll(ids); // popup preceded the new room
  assert.equal(store.listRooms('demo').length,4);
  await deleteAll([extra.id,...ids.reverse()],200);
  assert.deepEqual(store.workspaceIndex('demo').projects,['默认项目']);
  assert.equal(store.listRooms('demo').length,0);
  assert.equal(store.getRoom(live.id)?.projectName,'星港计划');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('project deletion rolls back earlier rooms and suppresses notifications if a later room is busy', t => {
  const db = openDatabase(':memory:');
  t.after(()=>db.close());
  const store = new RoomStore(db);
  const scheduler = new RoomScheduler(store,new AdapterRegistry());
  store.createProject('live','回滚',[process.cwd()]);
  const {id:first} = store.createRoom({projectName:'回滚',name:'一'});
  const {id:second} = store.createRoom({projectName:'回滚',name:'二'});
  assert.ok(scheduler.sendMessage({roomId:first,text:'保留',mode:'post_only'}).ok);
  store.createApproval({
    roomId:second, memberId:store.listMembers(second,false)[0].memberId,
    toolName:'write',title:'等待审批',relativePath:'sample.txt',scopeSummary:'test',
  });
  const events: string[] = [];
  store.onEvent(e=>events.push(e.eventType));
  assert.throws(()=>store.deleteProject('live','回滚',[first,second]), /「二」/);
  assert.deepEqual(events,[]);
  assert.equal(store.getLatestSeq(first),1);
  assert.equal(store.getRoom(second)?.projectName,'回滚');
  assert.ok(store.listProjects('live').includes('回滚'));
  assert.throws(()=>store.deleteProject('live','默认项目',[]), /默认项目/);
});

test('journal reflects moves, project changes and renames without a new message', async t => {
  const db = openDatabase(':memory:');
  const store = new RoomStore(db);
  const root = mkdtempSync(join(tmpdir(),'agent-chat-folder-'));
  const journal = new RoomJournal(store,root);
  t.after(async () => {
    await journal.close();
    db.close();
    rmSync(root,{recursive:true,force:true});
  });
  store.createProject('live','A',[root]);
  const {id} = store.createRoom({projectName:'A',name:'小组'});
  await journal.start();
  const files = journal.paths(id);
  async function check(project:string) {
    assert.ok(await journal.ready(id));
    const manifest = JSON.parse(readFileSync(files.members,'utf8'));
    assert.equal(manifest.project,project);
    assert.equal(manifest.name,'工作群');
  }
  store.editRoom(id,'live',{name:'工作群'});
  await check('A');
  store.editProject('live','A',{newName:'B'});
  await check('B');
  store.createProject('live','C',[process.cwd()]);
  store.editRoom(id,'live',{projectName:'C'});
  await check('C');
  store.deleteProject('live','C');
  await check('默认项目');
  store.deleteRoom(id,'live');
  assert.equal(await journal.ready(id),false);
  assert.equal(JSON.parse(readFileSync(files.members,'utf8')).name,'工作群');
});

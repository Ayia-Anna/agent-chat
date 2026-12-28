import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {RoomStore,RoomScheduler,AdapterRegistry,openDatabase,seedDemoWorkspace} from '../packages/server/src/index.ts';
import {matchAnswer} from '../packages/server/src/adapters/opencode.ts';
import {projectReply} from '../packages/server/src/native-exports.ts';

test('OpenCode background image job must correlate before consuming the final stop',()=>{
  const user={type:'user',id:'msg_1'};
  const part={type:'tool',name:'execute',state:{status:'completed',metadata:{toolCalls:[
    {tool:'generate_image',status:'completed',metadata:{jobID:'image_abc'}}]}}};
  const start={type:'assistant',finish:'tool-calls',content:[part]};
  const stop=(text:string)=>({type:'assistant',finish:'stop',time:{completed:1},content:[{type:'text',text}]});
  const idle={type:'idle',outcome:'succeeded'};
  const result=(jobID:string,state:string)=>({type:'synthetic',metadata:{source:'generate_image',jobID,state}});
  const history=[stop('starting'),start,user];
  assert.equal(matchAnswer([idle,...history],user.id).state,'running');
  assert.equal(matchAnswer([idle,stop('ok'),result('image_abc','completed'),...history],user.id).replyText,'ok');
  assert.equal(matchAnswer([idle,stop('credential error'),result('image_abc','error'),...history],user.id).replyText,'credential error');
  assert.equal(matchAnswer([idle,stop('foreign'),result('other','completed'),...history],user.id).state,'ambiguous');
  assert.equal(matchAnswer([idle,stop('foreign'),{...user,id:'other'},...history],user.id).state,'ambiguous');
});

test('project handoff supports nested files and multiple roots without scanning or following links',t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'ac-native-'));
  const child=path.join(folder,'job');
  fs.mkdirSync(child);
  const bytes=Buffer.from([0,1,255,0]);
  fs.writeFileSync(path.join(child,'work.bin'),bytes);
  fs.writeFileSync(path.join(child,'secret.pem'),'example');
  fs.writeFileSync(path.join(folder,'private'),'test');
  fs.linkSync(path.join(folder,'private'),path.join(child,'link'));
  fs.mkdirSync(path.join(child,'nested'));
  const large=path.join(child,'oversized.bin');
  fs.writeFileSync(large,'');
  fs.truncateSync(large,16*1024*1024+1);
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const db=openDatabase(':memory:'),store=new RoomStore(db);
  t.after(()=>db.close());
  seedDemoWorkspace(store);
  const seat=store.listMembers('room_demo_render',false).find(m=>m.bindingId)!;
  const binding=store.getBinding(seat.bindingId!)!;
  const second=path.join(folder,'second');
  fs.mkdirSync(second);
  fs.writeFileSync(path.join(second,'doc.md'),'ok');
  fs.writeFileSync(path.join(child,'nested','doc.md'),'v1');
  const roots=[child,second].map(f=>fs.realpathSync.native(f));
  db.prepare('INSERT INTO codex_session_projects(binding_id,project_id,roots,account_key) VALUES (?,?,?,?)')
    .run(binding.id,'test',JSON.stringify(roots),'test');
  const output=projectReply(db,binding,'review\n<ac-path>nested/doc.md</ac-path>',[],
    ['work.bin','secret.pem','link','../private',path.join(second,'doc.md'),'work.bin']);
  assert.match(output.text,/部分附件/);
  assert.deepEqual(output.files.map(f=>f.reference),[
    path.join(roots[0],'work.bin'),path.join(roots[1],'doc.md'),path.join(roots[0],'nested','doc.md')]);
  assert.deepEqual(output.files[0].bytes,bytes);
  assert.equal(projectReply(db,binding,'review work.bin',[]).files.length,0);
  assert.equal(projectReply(db,binding,'limit',[],[large]).files.length,0);
  assert.equal(projectReply(db,undefined,'denied',[],['work.bin']).files.length,0);
});

function harness(){
  const db=openDatabase(':memory:'),store=new RoomStore(db),adapters=new AdapterRegistry();
  seedDemoWorkspace(store);
  const scheduler=new RoomScheduler(store,adapters);
  const roomId='room_demo_render';
  const seats=store.listMembers(roomId,false).filter(m=>m.bindingId);
  return {db,store,scheduler,roomId,seats,adapters};
}

test('single manager dispatches one ordered round, charging the room once per distinct seat',async t=>{
  const {db,store,scheduler,roomId,seats,adapters}=harness();
  t.after(()=>db.close());
  const [a,b,c]=seats;
  store.updateMember(roomId,a.memberId,{isManager:true});
  const seen:string[]=[];
  adapters.mock.submit=async input=>{
    seen.push(input.binding.id);
    const manager=input.binding.id===a.bindingId;
    assert.equal(input.envelopeText.includes('你是本群管理员'),manager);
    return {state:'candidate',immediateReplyText:manager?
      '<ac-dispatch mode="roundtable" to="'+[c.memberId,b.memberId,c.memberId].join(',')+'">评审</ac-dispatch>':'OK'};
  };
  const sent=scheduler.sendMessage({roomId,mode:'mention',text:'请安排评审',responderMemberIds:[a.memberId]});
  await scheduler.drain();
  assert.deepEqual(seen,[a.bindingId,c.bindingId,b.bindingId]);
  assert.equal(store.getRoom(roomId)?.budgetRemaining,17);
  assert.equal(store.publishDeliveryReply(sent.deliveries![0].id,'duplicate').duplicate,true);
  assert.equal(store.getRoom(roomId)?.budgetRemaining,17);
  const dispatch=store.listMessages(roomId).find(m=>m.text==='评审')!;
  assert.equal(dispatch.fromMemberId,a.memberId);
  assert.deepEqual(dispatch.responders,[c.memberId,b.memberId]);
});

test('reassignment revokes outstanding requests and no agent can enable native output',async t=>{
  const {db,store,scheduler,roomId,seats,adapters}=harness();
  t.after(()=>db.close());
  const [a,b]=seats;
  store.updateMember(roomId,a.memberId,{isManager:true});
  adapters.mock.submit=async()=>({state:'running'});
  const sent=scheduler.sendMessage({roomId,mode:'mention',text:'请安排评审',responderMemberIds:[a.memberId]});
  await scheduler.drain();
  store.updateMember(roomId,b.memberId,{isManager:true});
  assert.deepEqual(store.listMembers(roomId).filter(m=>m.isManager).map(m=>m.memberId),[b.memberId]);
  store.publishDeliveryReply(sent.deliveries![0].id,'<ac-dispatch mode="independent" to="'+b.memberId+'">test</ac-dispatch>');
  assert.equal(store.getRoom(roomId)?.budgetRemaining,19);
  assert.equal(scheduler.sendMessage({roomId,mode:'mention',text:'test',fromMemberId:b.memberId,
    responderMemberIds:[a.memberId],nativeOutput:true,confirmedPreview:true}).ok,false);
  store.updateMember(roomId,b.memberId,{toolScope:'reply'});
  assert.equal(store.getMember(b.memberId)?.isManager,false);
});

test('manager dispatch enforces per-product reservations and task dependencies, normal owner messages remain independent',async t=>{
  const {setDispatchPolicy,dispatchPolicy}=await import('../packages/server/src/dispatch.ts');
  const {db,store,scheduler,roomId,seats,adapters}=harness();
  t.after(()=>db.close());
  const [manager,worker,reviewer]=seats;
  store.updateMember(roomId,manager.memberId,{isManager:true});
  adapters.mock.submit=async()=>({state:'candidate',immediateReplyText:'OK'});
  const send=()=>scheduler.sendMessage({roomId,fromMemberId:manager.memberId,text:'请审查',
    responderMemberIds:[worker.memberId],mode:'independent',managerOrder:true});
  const params={roomId,title:'前置',assigneeMemberId:worker.memberId,reviewerMemberId:reviewer.memberId};
  const first=store.createTask(params).task!;
  assert.equal(store.createTask({...params,dependencies:['nonexistent']}).ok,false);
  const second=store.createTask({...params,title:'执行',dispatchGate:true,dependencies:[first.id]}).task!;
  assert.equal(store.updateTask(second.id,{status:'in_progress'}).ok,false);
  assert.match(send().error!,/关联任务/);
  for(const status of ['in_progress','in_review','done'] as const)
    assert.ok(store.updateTask(first.id,{status,evidence:'tested'}).ok);
  assert.ok(store.updateTask(second.id,{status:'in_progress'}).ok);
  setDispatchPolicy(store,roomId,worker.product,1);
  assert.ok(send().ok);
  await scheduler.drain();
  assert.equal(store.getTask(second.id)?.dispatches?.[0].state,'published');
  assert.match(send().error!,/额度不足/);
  assert.equal(dispatchPolicy(store,roomId).find(r=>r.product===worker.product)?.used,1);
  assert.equal(store.getRoom(roomId)?.budgetRemaining,19);
  assert.ok(scheduler.sendMessage({roomId,text:'直接邀请',mode:'mention',responderMemberIds:[worker.memberId]}).ok);
  await scheduler.drain();
});
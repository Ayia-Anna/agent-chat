import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {RoomStore,RoomScheduler,AdapterRegistry,openDatabase,seedDemoWorkspace} from '../packages/server/src/index.ts';
import {matchAnswer} from '../packages/server/src/adapters/opencode.ts';
import {collectDrop} from '../packages/server/src/native-exports.ts';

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

test('local export keeps exact bytes once and rejects hardlinks, nested paths and key files',t=>{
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
  const output=collectDrop(fs.realpathSync.native(child),[{name:'copy',data:bytes.toString('base64')}]);
  assert.equal(output.skipped,true);
  assert.deepEqual(output.files,[{name:'work.bin',data:bytes.toString('base64')}]);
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
  assert.equal(store.getRoom(roomId)?.budgetRemaining,1);
  assert.equal(store.publishDeliveryReply(sent.deliveries![0].id,'duplicate').duplicate,true);
  assert.equal(store.getRoom(roomId)?.budgetRemaining,1);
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
  assert.equal(store.getRoom(roomId)?.budgetRemaining,3);
  assert.equal(scheduler.sendMessage({roomId,mode:'mention',text:'test',fromMemberId:b.memberId,
    responderMemberIds:[a.memberId],nativeOutput:true,confirmedPreview:true}).ok,false);
  store.updateMember(roomId,b.memberId,{toolScope:'reply'});
  assert.equal(store.getMember(b.memberId)?.isManager,false);
});

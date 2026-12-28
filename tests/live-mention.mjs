// Explicit opt-in. Creates two real conversations, never reuses an existing room.
// Requires an idle Agent Chat port and the installed Antigravity bridge.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHttpServer,AgentChatMcpHandler,RoomStore,RoomScheduler,AdapterRegistry,openDatabase} from '../packages/server/src/index.ts';
import {inviteNewSession} from '../packages/server/src/session-invites.ts';

if (process.argv[2]!=='--live') throw Error('Requires --live');
const {hook,mcp,sidecar}=JSON.parse(fs.readFileSync(path.join(os.homedir(),'.agent-chat','private','service-43120.json'),'utf8'));
assert.ok(hook && mcp && sidecar);
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'agent-chat-mention-'));
console.log('Isolated test directory:',path.basename(tmp));
const store=new RoomStore(openDatabase(path.join(tmp,'state.db')));
const adapters=new AdapterRegistry(null,true);
const scheduler=new RoomScheduler(store,adapters);
const server=createHttpServer(store,scheduler,adapters,new AgentChatMcpHandler(store,scheduler),
  {port:43120,hookToken:hook,mcpToken:mcp,sidecarToken:sidecar});
await server.listen();
try {
  const projectName='默认项目';
  const roomId=store.createRoom({mode:'live',projectName,name:'成员点名验收',budgetTotal:2}).id;
  async function invite(product,title,model,effort) {
    const {member}=await inviteNewSession(store,adapters,roomId,{
      product,title,model,effort,projectName,folders:[],requestId:randomUUID(),
      ...store.workspaceIndex('live').projectVersions[projectName],confirmUserNotification:true,
    });
    assert.ok(member && !member.isManager && member.toolScope==='collaborate');
    console.log(product,member.displayName,member.modelOverride,member.effortOverride);
    return member;
  }
  const model='gemini-4-neon',effort='high';
  const sender=await invite('codex','点名验收甲','gpt-6.3-astra','high');
  const target=await invite('antigravity','点名验收乙',model,effort);
  // Discard the creation-time cache. Only the real host hook can populate the observed model now.
  store.db.prepare('DELETE FROM session_models WHERE binding_id=?').run(target.bindingId);
  const token='AC-'+randomUUID().slice(0,8);
  const question=`@${target.displayName} 请只回复校验码 ${token}，无需点名任何人。`;
  const sent=scheduler.sendMessage({roomId,mode:'mention',inline:true,responderMemberIds:[sender.memberId],
    mentions:[{start:0,label:'@'+sender.displayName,memberId:sender.memberId}],
    text:`@${sender.displayName} 这是一轮群内点名测试，请原样发送下列一行，不要加引号或反引号，不要访问文件或调用工具。\n${question}`});
  assert.ok(sent.ok,sent.error);
  let previous='';
  for(let i=0;i<125;i++){
    await scheduler.pollNativeReplies();
    const messages=store.listMessages(roomId);
    const state=messages.flatMap(m=>m.deliveries.map(d=>d.targetProduct+':'+d.state)).join(' ');
    if(state!==previous)console.log(state);
    previous=state;
    if(messages.length>=3 || (messages.length===2&&!messages[1].deliveries.length) ||
      messages.some(m=>m.deliveries.some(d=>['cancelled','failed','ambiguous','unknown_submit'].includes(d.state))))break;
    await wait(1200);
  }
  const [initial,mention,reply]=store.listMessages(roomId);
  assert.equal(initial.deliveries.length,1);
  assert.equal(initial.deliveries[0].targetMemberId,sender.memberId);
  assert.equal(mention?.fromMemberId,sender.memberId);
  assert.ok(mention.text.includes(token));
  assert.deepEqual(mention.responders,[target.memberId]);
  assert.equal(mention.deliveries.length,1);
  assert.equal(mention.deliveries[0].state,'published');
  assert.equal(mention.deliveries[0].attemptCount,1);
  assert.equal(reply?.fromMemberId,target.memberId);
  assert.equal(reply.sourceDeliveryId,mention.deliveries[0].id);
  assert.equal(reply.text.trim(),token);
  const observed=store.getMember(target.memberId);
  assert.equal(observed.model,model);
  assert.equal(observed.effort,effort);
  assert.equal(store.getRoom(roomId).budgetRemaining,0);
  console.log('Verified one member relay, reply matched',token,'host reported',observed.model,observed.effort);
} finally {
  await server.close();
  store.db.close();
}

// Seed the isolated Windows installer test. No external client or account.
import fs from 'node:fs';
import path from 'node:path';
import {openDatabase,RoomStore,RoomScheduler,AdapterRegistry} from '../packages/server/src/index.ts';

const root=process.argv[2];
const bin=path.join(root,'@deepseek-ai/dsh/lib/bin.js');
fs.mkdirSync(path.dirname(bin),{recursive:true});
fs.writeFileSync(bin,`import {createInterface} from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
const root=${JSON.stringify(root)};
for await(const line of createInterface({input:process.stdin})){
  const {id,method,params}=JSON.parse(line);
  if(method==='session/prompt'){
    const sessionId=params.sessionId;
    fs.appendFileSync(path.join(root,sessionId+'.calls'),'1');
    const deadline=Date.now()+90000;
    while(!fs.existsSync(path.join(root,sessionId+'.finish'))){
      if(Date.now()>deadline)process.exit(1);
      await new Promise(r=>setTimeout(r,50));
    }
    console.log(JSON.stringify({method:'session/update',params:{sessionId,update:{
      sessionUpdate:'agent_message_chunk',content:{type:'text',text:'done '+sessionId}}}}));
  }
  console.log(JSON.stringify({id,result:id===1?{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}}:
    id===3?{stopReason:'end_turn'}:{}}));
}`);
const db=openDatabase(path.join(root,'agent-chat.sqlite'));
const store=new RoomStore(db);
const scheduler=new RoomScheduler(store,new AdapterRegistry());
store.setConnectorConfig('deepseek-harness',true,bin);
// Reserve two unsent seats. The packaged service launches the actual workers.
scheduler.detach();
for (const session of ['during','after','bridge']){
  const product=session==='bridge'?'antigravity':'deepseek-harness';
  const roomId=store.createRoom({name:session,mode:'live',projectName:'',budgetTotal:6}).id;
  const binding=store.upsertBinding({product,surface:'test',nativeSessionId:session,projectPath:root,
    nativeTitle:session,displayName:session,origin:'original',onlineState:'auto_reply',isDemo:false,
    capabilities:{discover:'pair',deliver:'sidecar',wake:'unverified',reply:'explicit_mcp',stream:false,
      cancel:'manual',idempotentSend:false,toolIsolation:'host_policy'}});
  store.addMembersBatch(roomId,[{bindingId:binding.id}]);
  const member=store.listMembers(roomId,false).find(m=>m.bindingId);
  const id=scheduler.sendMessage({roomId,mode:'mention',text:'test',responderMemberIds:[member.memberId]}).deliveries[0].id;
  if(session==='bridge'){
    store.updateDeliveryState(id,{state:'accepted',nativeRequestId:id,incrementAttempt:true});
    db.prepare('INSERT INTO reply_challenges VALUES (?,?)').run(id,'once');
    store.createApproval({id:'upgrade-approval',roomId,memberId:member.memberId,toolName:'worktree.write',
      title:'worktree',relativePath:'file.txt',scopeSummary:'test'});
    fs.writeFileSync(path.join(root,'args.json'),JSON.stringify({bindingId:binding.id,nativeSessionId:session,
      deliveryId:id,challenge:'once',text:'done bridge'}));
  }
}
await scheduler.drain();
db.close();

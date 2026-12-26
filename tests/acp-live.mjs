// Opt-in. Run with a real OpenCode 1.2.27 ACP executable and an isolated loopback model.
import {openDiscovery} from '../packages/server/src/adapters/process.ts';
import {RoomStore,RoomScheduler,AdapterRegistry,openDatabase} from '../packages/server/src/index.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
const exe=process.argv[2];
assert.ok(exe && fs.existsSync(exe));
const original=process.cwd();
const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'acp-check-'));
process.chdir(cwd);
for(const name of ['HOME','USERPROFILE','XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_STATE_HOME','OPENCODE_TEST_HOME'])process.env[name]=cwd;
process.env.OPENCODE_DISABLE_DEFAULT_PLUGINS='1';
process.env.OPENCODE_DISABLE_AUTOUPDATE='1';
process.env.OPENCODE_DISABLE_MODELS_FETCH='1';
process.env.PYTHONUTF8='1';
const target=path.join(cwd,'blocked.txt');
let calls=0;
const provider=http.createServer(async(req,res)=>{
  let body='';for await(const c of req)body+=c;
  console.log('provider',req.url,JSON.parse(body).tools?.length);
  const tool=JSON.parse(body).tools?.length && ++calls===1;
  const delta=tool?{role:'assistant',tool_calls:[{index:0,id:'call_check',type:'function',function:{name:'write',arguments:JSON.stringify({filePath:target,content:'blocked'})}}]}:{role:'assistant',content:'DONE'};
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  for(const choice of [{delta,finish_reason:null},{delta:{},finish_reason:tool?'tool_calls':'stop'}])
    res.write('data: '+JSON.stringify({id:'chatcmpl-test',object:'chat.completion.chunk',created:1,model:'local',choices:[{index:0,...choice}]})+'\n\n');
  res.end('data: [DONE]\n\n');
});
await new Promise(r=>provider.listen(0,'127.0.0.1',r));
provider.unref();
fs.writeFileSync('opencode.json',JSON.stringify({
  model:'loop/local',small_model:'loop/local',enabled_providers:['loop'],permission:{edit:'ask'},
  provider:{loop:{npm:'@ai-sdk/openai-compatible',name:'Loop',options:{baseURL:'http://127.0.0.1:'+provider.address().port+'/v1',apiKey:'dummy'},models:{local:{name:'local',tool_call:true}}}}
}));
const db=openDatabase(':memory:'),store=new RoomStore(db),adapters=new AdapterRegistry(),scheduler=new RoomScheduler(store,adapters);
// Use the generic ACP path registered for kimi-code with an explicit test binary.
const {capabilities}=await adapters.kimi.probe(exe);
for(const verdict of ['cancelled','denied','expired']){
  calls=0;
  const client=openDiscovery(exe,['acp']);
  async function rpc(id,method,params){
    const reply=client.wait(id,20000);
    client.send({id,jsonrpc:'2.0',method,params});
    const value=await reply;
    assert.ok(value?.result,JSON.stringify(value));
    return value.result;
  }
  let nativeSessionId;
  try{
    await rpc(1,'initialize',{protocolVersion:1,clientCapabilities:{}});
    nativeSessionId=(await rpc(2,'session/new',{cwd,mcpServers:[]})).sessionId;
  }finally{await client.close()}
  const b=store.upsertBinding({product:'kimi-code',surface:'test',nativeSessionId,projectPath:cwd,nativeTitle:'test',displayName:'OpenCode ACP test',origin:'original',onlineState:'auto_reply',isDemo:false,capabilities});
  const roomId=store.createRoom({projectName:'test',name:'ACP',mode:'live',budgetTotal:2}).id;
  store.addMembersBatch(roomId,[{bindingId:b.id}]);
  const member=store.listMembers(roomId,false).find(m=>m.bindingId);
  const sent=scheduler.sendMessage({roomId,mode:'mention',text:'fixture',confirmedPreview:true,responderMemberIds:[member.memberId]});
  assert.ok(sent.ok,sent.error);
  const done=scheduler.drain();
  let a;
  for(let i=0;i<200;i++){
    a=store.listApprovals('pending')[0];
    if(a)break;
    await wait(100);
  }
  assert.ok(a,JSON.stringify([cwd,calls,db.prepare('select state,error_text from deliveries').all()]));
  assert.equal(a.toolName,'acp.allow_once');
  if(verdict==='denied')store.resolveApproval(a.id,'denied','owner');
  if(verdict==='cancelled'){
    const stop=await scheduler.stopRoom(roomId);
    assert.equal(stop.cancelled,1);
    console.log('stop warnings',stop.externalWarnings);
  }
  await done;
  assert.equal(fs.existsSync(target),false);
  const approval=db.prepare('select status from approvals where id=?').get(a.id);
  assert.equal(approval.status,verdict==='cancelled'?'expired':verdict);
  assert.equal(db.prepare('select count(*) n from deliveries where room_id=? and attempt_count=1').get(roomId).n,1);
  console.log(verdict,calls,db.prepare('select status from approvals where id=?').get(a.id),db.prepare('select state from deliveries where room_id=?').get(roomId));
}
db.close();provider.close();process.chdir(original);
fs.rmSync(cwd,{recursive:true,force:true,maxRetries:5});

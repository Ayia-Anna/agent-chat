import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdapterRegistry, AgentChatMcpHandler, createHttpServer, initSchema, openDatabase,
  RoomScheduler, RoomStore } from '../packages/server/src/index.ts';
import { AcpAdapter } from '../packages/server/src/adapters/acp.ts';
import type { DiscoveredSession } from '../packages/server/src/adapters/types.ts';
import { planSeats,roles,saveRole } from '../packages/server/src/role-templates.ts';
import { diagnostics } from '../packages/server/src/diagnostics.ts';
import { inviteNewSession, newSessionOptions, pendingInvites, resolveInvite } from '../packages/server/src/session-invites.ts';
import { projectFolders } from '../packages/server/src/project-folders.ts';

test('demo folder validation keeps network hosts separate and rejects device paths without a filesystem lookup', () => {
  const paths = ['\\\\nas.example.com\\share\\lib', '\\\\192.168.1.23\\share\\lib'];
  assert.deepEqual(projectFolders([...paths, 'E:/code/', 'e:\\Code'],true),[...paths,'E:\\code']);
  for (const dir of ['\\\\.\\pipe\\example', '\\\\?\\C:\\dev', 'C:relative', '\\local'])
    assert.throws(()=>projectFolders([dir],true), /绝对路径/);
});

function setup(t: TestContext) {
  const db = openDatabase(':memory:');
  const store = new RoomStore(db), adapters = new AdapterRegistry();
  const scheduler = new RoomScheduler(store, adapters);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ac-project-')));
  const folders = ['源 目录', 'docs'].map(d => join(root,d));
  for (const path of folders) mkdirSync(path);
  t.after(() => { db.close(); rmSync(root,{recursive:true,force:true}); });
  const projectName = '验收';
  store.createProject('live', projectName, folders);
  const {id} = store.createRoom({ name: '群聊', projectName });
  const input = { ...store.workspaceIndex('live').projectVersions[projectName], product:'codex', projectName, folders, requestId:randomUUID(), title:'审阅员' };
  const invite = (params:object = {}) => inviteNewSession(store, adapters, id, {...input,...params});
  const options = (product: Parameters<typeof newSessionOptions>[3]) => newSessionOptions(store, adapters, id, product);
  return {store, adapters, scheduler, db, folders, root, projectName, id, input, invite, options};
}

test('HTTP project validation, ordered folders, safe edits, and no implicit folderless projects', async t => {
  const { store, scheduler, adapters, db, folders, root } = setup(t);
  const app = createHttpServer(store, scheduler, adapters, new AgentChatMcpHandler(store, scheduler), {port:0});
  const { url } = await app.listen();
  try {
    const request = async (method:string, path:string, status:number, body?:object) => {
      const r=await fetch(url+'/v1/'+path,{method,headers:{Authorization:'Bearer '+app.bearerToken,'Content-Type':'application/json'},
        body:body&&JSON.stringify({mode:'live',...body})});
      const data = await r.json() as Record<string,unknown>;
      assert.equal(r.status,status,JSON.stringify(data));
      return data;
    };
    writeFileSync(join(root,'file'),'x');
    for (const invalid of [undefined,folders[0],[],['relative'],[join(root,'file')],[join(root,'gone')],[null]]) {
      await request('POST','projects',400,{name:'Other',folders:invalid});
    }
    await request('POST','rooms',400,{projectName:'Other',name:'test'});
    await request('PATCH','projects',400,{name:'默认项目',...store.workspaceIndex('live').projectVersions.默认项目,folders});
    await request('POST','projects',201,{name:'Other',folders:[...folders,folders[1],folders[0]+'/']});
    assert.deepEqual(store.getProjectFolders('live','other'),folders);
    await request('PATCH','projects',400,{name:'Other',...store.workspaceIndex('live').projectVersions.Other,folders:[]});
    const stale=store.workspaceIndex('live').projectVersions.Other;
    await request('PATCH','projects',200,{name:'Other',...stale,folders:[folders[1]]});
    await request('PATCH','projects',409,{name:'Other',...stale,folders});
    await request('DELETE','projects',409,{name:'Other',...stale});
    await request('PATCH','projects',200,{name:'Other',...store.workspaceIndex('live').projectVersions.Other,newName:'__proto__'});
    initSchema(db);
    const index=await request('GET','rooms?mode=live',200);
    assert.deepEqual(index.projectFolders,{'默认项目':[],验收:folders,['__proto__']:[folders[1]]});
    assert.deepEqual(store.workspaceIndex('demo').projectFolders,{'默认项目':[]});
    const auto = await request('POST','projects',201,{folders:[folders[0]+'/', folders[1]]});
    assert.equal(auto.name,'源 目录');
    assert.deepEqual(auto.folders,folders);
    assert.equal(auto.projectId,store.workspaceIndex('live').projectVersions['源 目录'].projectId);
    await request('POST','projects',409,{name:'   ',folders});
    assert.equal((await request('POST','projects',201,{name:'  ',folders:[...folders].reverse()})).name,'docs');
    await request('POST','projects',400,{name:3,folders});
    await request('POST','projects',400,{mode:'demo',folders:['C:/demo/默认项目']});
    await request('POST','projects',400,{mode:'demo',folders:['C:/demo/'+'a'.repeat(49)]});
    assert.equal((await request('POST','projects',201,{mode:'demo',name:'',folders:['\\\\nas\\team\\共享目录\\']})).name,'共享目录');
    const room = store.createRoom({name:'测试',projectName:'',mode:'demo'});
    const entry = 'rooms/'+room.id+'/new-session';
    const result = await request('GET',entry+'?product=opencode',200);
    assert.equal((result.options as unknown[]).length,2);
    const joined = await request('POST',entry,201,{...store.workspaceIndex('demo').projectVersions.默认项目,product:'opencode',requestId:randomUUID(),folders:[],projectName:'默认项目'});
    assert.equal((joined.member as {product:string}).product,'opencode');
  } finally { await app.close(); }
});

test('new demo conversations never reach real adapters or inherit history and privileges', async t => {
  const { store, adapters, scheduler } = setup(t);
  adapters.codex.creationModels = async () => { throw Error('must not call real adapters'); };
  const room = store.createRoom({name:'群',mode:'demo',projectName:''});
  scheduler.sendMessage({roomId:room.id,mode:'post_only',text:'私密历史'});
  const options = await newSessionOptions(store, adapters, room.id, 'codex');
  const input = {...store.workspaceIndex('demo').projectVersions.默认项目,projectName:'默认项目',folders:[],product:'codex',requestId:randomUUID(),
    title:'协作者',model:options.options[0].id,effort:'high'};
  const first = await inviteNewSession(store, adapters, room.id, input);
  assert.ok(first.member);
  assert.equal(first.member.visibleFromSeq,1);
  assert.equal(first.member.canWrite,false);
  assert.equal(first.member.modelOverride,input.model);
  assert.equal(first.member.effortOverride,'high');
  assert.equal(first.member.origin,'new_session');
  assert.equal(store.getBinding(first.member.bindingId!)?.isDemo,true);
  assert.equal(store.listMessages(room.id).length,1);
  assert.deepEqual(await inviteNewSession(store, adapters, room.id, input),first);
  await assert.rejects(inviteNewSession(store, adapters, room.id, {...input, effort:'low'}),/其他邀请/);
  const next = await inviteNewSession(store, adapters, room.id, {...input,requestId:randomUUID()});
  assert.notEqual(first.member.nativeSessionKey,next.member?.nativeSessionKey);
  store.removeMember(room.id,first.member.memberId);
  await assert.rejects(inviteNewSession(store, adapters, room.id, input),/已处理/);
  assert.equal(store.listBindings({isDemo:false}).length,0);
});

test('rejections happen before native creation, including private rooms and missing or mismatched roots', async t => {
  const { store, adapters, db, id, folders, invite, options } = setup(t);
  adapters.codex.creationModels = async () => [];
  adapters.codex.createSession = async () => assert.fail('must not create');
  await assert.rejects(invite({folders:[folders[0]]}),/变化/);
  await assert.rejects(invite({model:'unknown'}),/不可用/);
  await assert.rejects(invite({effort:'high'}),/不可用/);
  for (const product of ['opencode','deepseek-harness','kimi-code'] as const)
    await assert.rejects(invite({product}),/一个工作目录/);
  await assert.rejects(invite({product:'antigravity'}),/以用户身份/);
  await assert.rejects(invite({product:'mock'}),/Agent/);
  store.setConnectorConfig('codex',false);
  assert.throws(()=>options('codex'),/禁用/);
  store.setConnectorConfig('codex',true);
  db.prepare('INSERT INTO private_sessions VALUES (?,?)').run('private', id);
  await assert.rejects(invite(),/专用私聊/);
  db.exec('DELETE FROM private_sessions');
  rmSync(folders[0],{recursive:true});
  await assert.rejects(invite(),/不可访问/);
  assert.equal(store.listBindings().length,0);
});

test('native creation reserves the request, commits a receipt, and drives Codex delivery from the original roots', async t => {
  const {store, adapters, scheduler, id, folders, invite, projectName} = setup(t);
  adapters.codex.creationModels = async () => [{id:'test',efforts:['high'],contextWindow:123,defaultEffort:'high'}];
  const receipt = {roots:folders, projectId:'verified', accountKey:'account'};
  const model = {model:'test',effort:'high'};
  let finish!: (session: DiscoveredSession) => void;
  let notify!: () => void;
  const pending = new Promise<DiscoveredSession>(resolve => { finish = resolve; });
  const called = new Promise<void>(resolve => { notify = resolve; });
  let count=0;
  adapters.codex.createSession = async input => {
    count++;
    assert.deepEqual(input.folders,folders);
    assert.equal(input.model,'test');
    notify();
    return pending;
  };
  const operation=invite(model);
  await called;
  await assert.rejects(invite(model),/已提交/);
  finish({ ...model, nativeSessionId:'test-thread',nativeTitle:'审阅员',projectPath:folders[0],
    surface:'codex-app-server',onlineState:'auto_reply',capabilities:(await adapters.mock.probe()).capabilities,
    codexProject:receipt });
  const {member}=await operation;
  assert.ok(member);
  assert.equal(member.origin,'new_session');
  assert.deepEqual(await invite(model),{member});
  assert.equal(count,1);
  store.editProject('live',projectName,{...store.workspaceIndex('live').projectVersions[projectName],folders:[folders[1]]});
  let dispatched=false;
  adapters.codex.submit = async input=>{
    dispatched=true;
    assert.deepEqual(input.codexProject,receipt);
    assert.equal(input.binding.projectPath,folders[0]);
    assert.equal(input.model,'test');
    assert.equal(input.effort,'high');
    return {state:'candidate',immediateReplyText:'已收到'};
  };
  const message=scheduler.sendMessage({roomId:id,text:'hello',mode:'mention',
    responderMemberIds:[member.memberId],confirmedPreview:true});
  assert.ok(message.ok);
  await scheduler.drain();
  assert.ok(dispatched);
  assert.equal(store.listMessages(id).at(-1)?.text,'已收到');
});

test('moving a room mid-creation leaves no partial binding or member, and uncertain results are not replayed',async t=>{
  const {store, adapters, id, invite, projectName, folders}=setup(t);
  adapters.codex.creationModels=async()=>[];
  let count=0;
  adapters.codex.createSession=async()=>{
    count++;
    store.editRoom(id,'live',{projectName:'默认项目'});
    return {nativeSessionId:'orphan',nativeTitle:'test',projectPath:folders[0],
      onlineState:'auto_reply',surface:'test',capabilities:(await adapters.mock.probe()).capabilities};
  };
  await assert.rejects(invite(),/变化/);
  assert.equal(store.listMembers(id).length,1);
  assert.equal(store.listBindings().length,0);
  store.editRoom(id,'live',{projectName});
  await assert.rejects(invite(),/已提交/);
  assert.equal(count,1);
});

test('ACP preparations and final invitation share a single native ID and commit only after configuration',async t=>{
  const {store, adapters, id, invite, projectName, folders, root, options}=setup(t);
  const trace=join(root,'trace.jsonl');
  const adapter=new AcpAdapter({product:'deepseek-harness',displayName:'DSH',command:process.execPath,
    args:[join(process.cwd(),'tests','acp-fixture.mjs'),'create',trace]});
  adapters.dsh.canCreate=adapter.canCreate.bind(adapter);
  adapters.dsh.prepareSession=adapter.prepareSession.bind(adapter);
  const input={product:'deepseek-harness',folders:[folders[0]]};
  store.editProject('live',projectName,{...input,...store.workspaceIndex('live').projectVersions[projectName]});
  Object.assign(input,store.workspaceIndex('live').projectVersions[projectName]);
  assert.equal((await options('deepseek-harness')).prepare,true);
  await assert.rejects(invite(input),/请先创建/);
  const fresh=await invite({...input,prepare:true});
  assert.equal(fresh.model,'["a","alpha"]');
  const selected={...input,model:'["b","beta"]'};
  const changed=await invite({...selected,prepare:true});
  assert.deepEqual(changed.options?.[1].efforts,['medium','high']);
  assert.equal(store.listMembers(id).length,1);
  await assert.rejects(invite({...selected,effort:'low'}),/不支持/);
  const result=await invite({...selected,effort:'high'});
  assert.equal(result.member?.model,'Provider B / Beta');
  assert.equal(result.member?.effort,'high');
  assert.equal(store.listMembers(id).length,2);
  assert.equal(readFileSync(trace,'utf8').match(/session\/new/g)?.length,1);
});

test('ACP with no selected model must select one before joining, including receipt recovery',async t=>{
  const {store,adapters,id,invite,projectName,folders}=setup(t);
  const adapter=new AcpAdapter({product:'kimi-code',displayName:'Kimi',command:process.execPath,
    args:[join(process.cwd(),'tests','acp-fixture.mjs'),'create-unconfigured']});
  adapters.kimi.canCreate=adapter.canCreate.bind(adapter);
  adapters.kimi.prepareSession=adapter.prepareSession.bind(adapter);
  adapters.kimi.discover=adapter.discover.bind(adapter);
  store.editProject('live',projectName,{folders:[folders[0]],...store.workspaceIndex('live').projectVersions[projectName]});
  const input={product:'kimi-code',folders:[folders[0]],requestId:randomUUID(),...store.workspaceIndex('live').projectVersions[projectName]};
  assert.equal((await invite({...input,prepare:true})).model,'');
  await assert.rejects(invite(input),/尚未设置模型/);
  await assert.rejects(resolveInvite(store,adapters,id,input.requestId,'resume'),/尚未设置模型/);
  assert.equal((await invite({...input,model:'["a","alpha"]'})).member?.model,'Provider A / Alpha');
});

test('Antigravity uses the injected service for idle unassigned conversations and sends no prompt',async t=>{
  const { store } = setup(t);
  const requests: unknown[] = [];
  let checks=0;
  const server = http.createServer(async (req, res) => {
    if(req.url?.endsWith('/ListConversations')){
      res.end(JSON.stringify({conversations:[{id:'test-id',metadata:{projectId:'outside-of-project'}},
        {id:'grouped',metadata:{projectId:'wrong'}},{id:'child',metadata:{rootConversationId:'test-id'}}]}));
      return;
    }
    if(req.url?.endsWith('/GetConversation')){
      res.end(JSON.stringify({id:'test-id',metadata:{projectId:'outside-of-project'},state:{runState:checks++===1?'RUN_STATE_RUNNING':'RUN_STATE_IDLE'}}));
      return;
    }
    if (req.headers['x-antigravity-csrf-token'] !== 'fixture' ||
        req.url !== '/product.v1.ConversationService/CreateConversation') {
      res.writeHead(403).end();
      return;
    }
    const data = [];
    for await (const chunk of req) data.push(chunk);
    requests.push(JSON.parse(Buffer.concat(data).toString()));
    const projectId = requests.length === 1 ? 'outside-of-project' : 'wrong';
    res.end(JSON.stringify({conversation:{ id:'test-id', metadata:{projectId} }}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();});
  const { port } = server.address() as { port:number };
  const registry=new AdapterRegistry({address:'127.0.0.1:'+port,csrf:'fixture'});
  const {id}=store.createRoom({name:'默认群',projectName:''});
  const request=(confirmUserNotification=true)=>inviteNewSession(store,registry,id,{product:'antigravity',title:'测试',confirmUserNotification,folders:[],
    ...store.workspaceIndex('live').projectVersions.默认项目,projectName:'默认项目',requestId:randomUUID()});
  await assert.rejects(request(false),/以用户身份/);
  const {member}=await request();
  assert.equal(member?.model,'flash');
  assert.equal(member?.modelOverride,'flash');
  assert.deepEqual((await registry.antigravity.discover(undefined,true)).map(s=>s.nativeSessionId),['test-id']);
  const binding=store.listBindings().find(b=>b.nativeSessionId==='test-id')!;
  assert.equal((await registry.antigravity.submit({deliveryId:'check',binding,roomId:id,isDemo:false,
    envelopeText:'test',promptText:'test',authorDisplayName:'owner',recipientDisplayName:'test'})).state,'queued_not_woken');
  assert.equal(checks,3);
  assert.deepEqual(requests,[{title:'测试',model:'flash'}]);
  await assert.rejects(request(),/项目不匹配/);
  assert.equal(store.listBindings().length,1);
});

test('stale edits and invites reject ABA folder changes and delete/recreate under the same name',async t=>{
  const {store,projectName,folders,invite}=setup(t);
  const current=()=>store.workspaceIndex('live').projectVersions[projectName];
  const v1=current();
  const write=(version:typeof v1)=>store.editProject('live',projectName,{...version,folders});
  write(v1);
  const v2=current();
  assert.equal(v1.projectId,v2.projectId);
  assert.equal(v2.revision,v1.revision+1);
  assert.throws(()=>write(v1),/冲突/);
  await assert.rejects(invite(),/变化/);
  store.deleteProject('live',projectName);
  store.createProject('live',projectName,folders);
  assert.notEqual(v1.projectId,current().projectId);
  assert.throws(()=>write(v1),/冲突/);
});

test('restart after a native receipt, recover once with the same ID and no host writes',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ac-recovery-')),adapters=new AdapterRegistry();
  const file=join(root,'persistent.db');
  let store=new RoomStore(openDatabase(file));
  const {id}=store.createRoom({projectName:'',name:'恢复'});
  const requestId=randomUUID();
  const input={requestId,product:'codex',title:'secret-title',projectName:'默认项目',folders:[],
    ...store.workspaceIndex('live').projectVersions.默认项目};
  let count=0;
  adapters.codex.creationModels=async()=>[];
  adapters.codex.createSession=async params=>{
    count++;
    const session={nativeSessionId:'prefix-private-abc123',nativeTitle:'secret-title',projectPath:root,
      capabilities:(await adapters.mock.probe()).capabilities,onlineState:'auto_reply' as const,surface:'codex-app-server'};
    params.onCreated!(session.nativeSessionId,session);
    throw Error('interrupted token secret-value');
  };
  await assert.rejects(inviteNewSession(store,adapters,id,input),/未确认/);
  assert.doesNotMatch(JSON.stringify(diagnostics(store)),/secret|private|persistent/);
  store.db.prepare("UPDATE session_invites SET state='creating'").run();
  store.db.close();
  store=new RoomStore(openDatabase(file));
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true,maxRetries:4})});
  assert.equal(pendingInvites(store,id)[0].tail,'…abc123');
  assert.doesNotMatch(JSON.stringify(pendingInvites(store,id)),/private|secret/);
  adapters.codex.verifyCreated=async()=>false;
  await assert.rejects(resolveInvite(store,adapters,id,requestId,'resume'),/核对/);
  adapters.codex.verifyCreated=async s=>s.nativeSessionId==='prefix-private-abc123';
  const results=await Promise.allSettled([1,2].map(()=>resolveInvite(store,adapters,id,requestId,'resume')));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(store.listBindings()[0].nativeSessionId,'prefix-private-abc123');
  assert.equal(count,1);
  assert.equal(pendingInvites(store,id).length,0);
  assert.ok(diagnostics(store).some(row=>row.stage==='verify'&&row.outcome==='rejected'));
});

test('unknown result cannot replay and abandoning it never invokes the host',async t=>{
  const {store,id,adapters,input,invite}=setup(t);
  let count=0;
  adapters.codex.creationModels=async()=>[];
  adapters.codex.createSession=async()=>{count++;throw Error('no response')};
  await assert.rejects(invite());
  await assert.rejects(resolveInvite(store,adapters,id,input.requestId,'resume'),/未重新创建/);
  await resolveInvite(store,adapters,id,input.requestId,'abandon');
  assert.equal(pendingInvites(store,id).length,0);
  await assert.rejects(invite(),/已提交/);
  assert.equal(count,1);
});

test('role templates isolate workspace and permissions, one revoked model does not cancel other seats',async t=>{
  const {store,adapters}=setup(t);
  const room=store.createRoom({name:'三席',projectName:'',mode:'demo'});
  for(const [i,title] of ['审查','实现','验证','无效'].entries())
    saveRole(store,adapters,'demo',{title,product:i%2?'codex':'opencode',roleNote:title+'角色',
      model:i===3?'revoked':'',token:'secret',canWrite:true,isManager:true,autoApprove:['worktree.write']});
  const list=roles(store,'demo');
  assert.equal(roles(store,'live').length,0);
  assert.doesNotMatch(JSON.stringify(list),/secret|autoApprove|canWrite/);
  const ordered=['审查','无效','实现','验证'].map(name=>list.find(r=>r.title===name)!.id);
  const result=await planSeats(store,room,{version:store.workspaceIndex('demo').projectVersions.默认项目,roles:ordered})!(adapters);
  assert.equal(result.filter(r=>!!r.error).length,1);
  assert.match(result[1].error!,/不可用/);
  const seats=store.listMembers(room.id).filter(m=>m.bindingId);
  assert.equal(new Set(seats.map(m=>m.nativeSessionKey)).size,3);
  assert.ok(seats.every(m=>!m.canWrite&&!m.isManager&&!m.autoApprove?.length&&m.roleNote===m.displayName+'角色'));
});

test('creation capability contracts and changed project after receipt',async t=>{
  const {store,adapters,projectName,folders,id,invite,input,options}=setup(t);
  adapters.codex.creationModels=async()=>[];
  assert.equal((await options('codex')).capabilities.maxRoots,null);
  adapters.codex.createSession=async()=>{
    store.editProject('live',projectName,{...input,folders});
    return {nativeSessionId:'orphan-id',nativeTitle:'test',projectPath:folders[0],
      onlineState:'auto_reply',surface:'test',capabilities:(await adapters.mock.probe()).capabilities};
  };
  await assert.rejects(invite(),/变化/);
  await assert.rejects(resolveInvite(store,adapters,id,input.requestId,'resume'),/版本/);
  store.editRoom(id,'live',{projectName:'默认项目'});
  adapters.dsh.canCreate=adapters.kimi.canCreate=async()=>true;
  adapters.opencode.creationModels=async()=>[];
  for(const product of ['kimi-code','deepseek-harness','opencode'] as const){
    const {capabilities}=await options(product);
    assert.equal(capabilities.maxRoots,1);
    assert.equal(capabilities.modelTiming,product==='opencode'?'before':'after');
  }
});
test('Kimi and DSH recover a prepared seat via list and resume only, without writing model settings',async t=>{
  for(const product of ['kimi-code','deepseek-harness'] as const){
    const {store,adapters,projectName,folders,root,invite,id,input}=setup(t);
    const trace=join(root,'recovery.jsonl');
    const fixture=new AcpAdapter({product,displayName:product,command:process.execPath,
      args:[join(process.cwd(),'tests','acp-fixture.mjs'),'create',trace]});
    const adapter=product==='kimi-code'?adapters.kimi:adapters.dsh;
    adapter.canCreate=fixture.canCreate.bind(fixture);
    adapter.prepareSession=fixture.prepareSession.bind(fixture);
    adapter.discover=fixture.discover.bind(fixture);
    store.editProject('live',projectName,{...input,folders:[folders[0]]});
    await invite({product,prepare:true,folders:[folders[0]],...store.workspaceIndex('live').projectVersions[projectName]});
    await resolveInvite(store,adapters,id,input.requestId,'resume');
    const calls=readFileSync(trace,'utf8');
    assert.equal(calls.match(/session\/new/g)?.length,1);
    assert.match(calls,/session\/list/);
    assert.match(calls,/session\/resume/);
    assert.doesNotMatch(calls,/session\/(set_config_option|prompt)/);
    assert.equal(store.listBindings()[0].nativeSessionId,'test');
  }
});
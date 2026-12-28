import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {AdapterRegistry,RoomStore,RoomScheduler,openDatabase} from '../packages/server/src/index.ts';
import {inviteNewSession,newSessionOptions,resolveInvite} from '../packages/server/src/session-invites.ts';

type Project={id:string;name:string;projectResources:{resources:Array<{folderUri?:string;gitFolder?:{folderUri:string};remoteResource?:object}>}; archived?:boolean};
async function fixture(t:TestContext){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'agent-chat-agr-')));
  const folders=['甲 #1','Git %23'].map(name=>join(root,name));
  for(const dir of folders)mkdirSync(dir);
  mkdirSync(join(folders[1],'.git'));
  const projectName='测试项目';
  const projects=new Map<string,Project>(), conversations=new Map<string,string>();
  const calls:string[]=[];
  const flags={partial:false,mismatch:false,wrongConversation:false,unavailable:false};
  const server=http.createServer(async(req,res)=>{
    const method=req.url!.split('/').pop()!;
    const chunks=[];
    for await(const c of req)chunks.push(c);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const send=(data:object)=>res.end(JSON.stringify(data));
    const api=method.endsWith('Conversation')?'product.v1.ConversationService':'exa.language_server_pb.LanguageServerService';
    if(req.headers['x-antigravity-csrf-token']!=='fixture'||req.url!=='/'+api+'/'+method)return res.writeHead(403).end();
    calls.push(method);
    switch(method){
      case 'ListProjects':
        assert.equal(body.backend,'BACKEND_TYPE_LOCAL');
        return send({projectIds:['outside-of-project',...projects.keys()]});
      case 'ReadProjects':
        if(flags.partial)return send({projects:[],failedIds:body.ids});
        return send({projects:body.ids.map((id:string)=>projects.get(id)).reverse()});
      case 'CreateProject':
        assert.equal(body.backend,'BACKEND_TYPE_LOCAL');
        assert.equal(body.project.name,projectName);
        assert.equal(body.project.isWorkspaceOnly,false);
        assert.ok(!body.project.settings && !body.project.permissionGrants);
        projects.set(body.project.id,body.project);
        return send({});
      case 'ReadProject':
        return send({project:projects.get(body.id),notFoundOnDisk:flags.mismatch});
      case 'CreateConversation':{
        assert.ok(!body.prompt && projects.has(body.projectId));
        const id=randomUUID();
        conversations.set(id,body.projectId);
        return send({conversation:{id,metadata:{projectId:body.projectId,rootConversationId:id}}});
      }
      case 'GetConversation':
        if(flags.unavailable)return res.writeHead(503).end();
        return send({id:body.conversationId,metadata:{
          projectId:flags.wrongConversation?'other':conversations.get(body.conversationId),
        },state:{runState:'RUN_STATE_IDLE'}});
      default:return res.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const {port}=server.address() as {port:number};
  const adapters=new AdapterRegistry({address:'127.0.0.1:'+port,csrf:'fixture'});
  const file=join(root,'state.db');
  let store=new RoomStore(openDatabase(file));
  t.after(()=>{server.close();store.db.close();rmSync(root,{recursive:true,force:true});});
  store.createProject('live',projectName,folders);
  const roomId=store.createRoom({name:'群聊',projectName,mode:'live'}).id;
  const input={product:'antigravity',projectName,folders,confirmUserNotification:true,
    ...store.workspaceIndex('live').projectVersions[projectName]};
  const invite=(requestId=randomUUID())=>inviteNewSession(store,adapters,roomId,{...input,requestId});
  function restart(){
    store.db.close();
    store=new RoomStore(openDatabase(file));
    new RoomScheduler(store,adapters).reconcileOnStartup();
    return store;
  }
  return {adapters,projects,conversations,flags,calls,store,roomId,folders,projectName,invite,restart};
}

test('Antigravity exact local roots include git and escaped paths, concurrent invitations share only the project',async t=>{
  const f=await fixture(t);
  const options=await newSessionOptions(f.store,f.adapters,f.roomId,'antigravity');
  assert.equal(options.capabilities.maxRoots,null);
  assert.equal(options.capabilities.projectStrategy,'exact');
  assert.equal(f.calls.length,0);
  const [a,b]=await Promise.all([f.invite(),f.invite()]);
  assert.notEqual(a.member?.nativeSessionKey,b.member?.nativeSessionKey);
  assert.equal(f.projects.size,1);
  assert.equal(f.calls.filter(c=>c==='CreateProject').length,1);
  const [p]=f.projects.values();
  const [first,second]=p.projectResources.resources;
  assert.equal(fileURLToPath(first.folderUri!).toLowerCase(),f.folders[0].toLowerCase());
  assert.equal(fileURLToPath(second.gitFolder!.folderUri).toLowerCase(),f.folders[1].toLowerCase());
  p.projectResources.resources.reverse();
  p.name='不同名称';
  await f.invite();
  assert.equal(f.projects.size,1);
  assert.equal(f.conversations.size,3);
  assert.ok([...f.conversations.values()].every(id=>id===p.id));
});

test('Antigravity rejects a partial list and unconfirmed project, skips subsets, supersets, remote and archived projects',async t=>{
  const f=await fixture(t);
  const roots=f.folders.map(folder=>({folderUri:pathToFileURL(folder).href}));
  for(const [id,resources] of Object.entries({subset:roots.slice(0,1),superset:[...roots,{folderUri:pathToFileURL(tmpdir()).href}],
    remote:[...roots,{remoteResource:{}}],archived:roots})){
    f.projects.set(id,{name:f.projectName,id,projectResources:{resources},archived:id==='archived'});
  }
  f.flags.partial=true;
  await assert.rejects(f.invite(),/完整读取/);
  assert.equal(f.projects.size,4);
  f.flags.partial=false;
  f.flags.mismatch=true;
  await assert.rejects(f.invite(),/目录与选择不符/);
  assert.equal(f.projects.size,5);
  assert.equal(f.conversations.size,0);
});

test('Antigravity recovers a saved creation receipt after restart without a second write and blocks later root drift',async t=>{
  const f=await fixture(t);
  const request=randomUUID();
  f.flags.wrongConversation=true;
  await assert.rejects(f.invite(request),/未确认/);
  const store=f.restart();
  await assert.rejects(resolveInvite(store,f.adapters,f.roomId,request,'resume'),/核对/);
  f.flags.wrongConversation=false;
  await resolveInvite(store,f.adapters,f.roomId,request,'resume');
  assert.equal(f.calls.filter(c=>c==='CreateConversation').length,1);
  const db=f.restart();
  const member=db.listMembers(f.roomId).find(m=>m.product==='antigravity')!;
  const scheduler=new RoomScheduler(db,f.adapters);
  async function send(){
    const r=scheduler.sendMessage({roomId:f.roomId,mode:'mention',text:'测试',confirmedPreview:true,responderMemberIds:[member.memberId]});
    assert.ok(r.ok && r.deliveries?.length);
    await scheduler.drain();
    return db.getDelivery(r.deliveries[0].id)!;
  }
  f.flags.unavailable=true;
  assert.equal((await send()).state,'failed');
  f.flags.unavailable=false;
  const [p]=f.projects.values();
  p.projectResources.resources.pop();
  const refused=await send();
  assert.equal(refused.state,'failed');
  assert.match(refused.errorText!,/源文件夹已变化/);
});

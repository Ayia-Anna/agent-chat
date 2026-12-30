import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { codexAccountKey } from '../packages/server/src/adapters/codex-projects.ts';
import { CodexRun } from '../packages/server/src/adapters/codex-rpc.ts';
import type { SubmitDeliveryInput } from '../packages/server/src/adapters/types.ts';

// Exercise the actual stdio exchange. An async question is an agentMessage,
// unlike a requestUserInput RPC, and the empty final can arrive first.
const account = { account: { type: 'chatgpt', email: 'fixture@example.com' } };
const simulation = `
import assert from 'node:assert/strict';
import {createInterface} from 'node:readline';
const scenario=new URL(import.meta.url).hash.slice(1);
let reads=0;
const mode=scenario==='recover'?'steer':scenario;
const desktop=mode.startsWith('desktop');
const thread={id:'source',model:'model1',reasoningEffort:null,projectId:'project',cwd:process.cwd(),status:{type:'idle'}};
const roots=[thread.cwd], ask={id:'call_color',type:'agentMessage',phase:'final_answer',delivery:'async',
  questions:[{title:'Color?',options:['Red','Blue']}],text:'Color?'};
const send=msg=>console.log(JSON.stringify(msg));
let ended=false,started=0,answer,clientId,turn='first',inputId;
for await (const line of createInterface({input:process.stdin})){
 const {id,method,params:p}=JSON.parse(line);
 if (id==null) continue;
 let result={};
 if(method==='config/read')result={config:{projects:{[thread.cwd]:{trust_level:'trusted'}}}};
 if(method==='thread/list')result={data:[thread]};
 if(method==='thread/read')result={thread};
 if(method==='project/read')result={project:{id:'project',roots:[{path:thread.cwd}]}};
 if(method==='account/read' && (scenario==='auth'||scenario==='timeout'||(scenario==='recover'&&reads++===0))){
   send({id,error:{code:-1,message:scenario==='auth'?'401 Unauthorized':'network timeout'}});continue;
 }
 if(method==='account/read')result=${JSON.stringify(account)};
 if(method==='thread/resume'){
   if(desktop || mode==='locked'){
     send({id,error:{code:-1,message:'already has an active writer'}});continue;
   }
   assert.equal(p.sandbox,'workspace-write');
   result={thread,sandbox:{type:'workspaceWrite'},runtimeWorkspaceRoots:roots};
 }
 if(method==='thread/fork')throw Error('unexpected fork');
 if(method==='thread/queue/list')result={data:[]};
 if(method==='thread/queue/add'){
   assert.ok(desktop);assert.equal(p.threadId,'source');
   if(!started++){
     assert.equal(p.input[0].text,'original job');
   }else{
     assert.equal(started,2);assert.ok(mode==='desktop'||mode==='desktop-open');
     assert.equal(p.clientUserMessageId,clientId+':answer:first');
     assert.equal(p.input.length,1);assert.ok(p.input[0].text.includes('Blue'));
     assert.ok(!p.input[0].text.includes('original job'));
     turn='second';answer='Blue';
   }
   clientId=p.clientUserMessageId;
   result={queuedSubmission:{id:'queue-'+turn,clientUserMessageId:clientId}};
   send({method:'turn/completed',params:{threadId:'source',turn:{id:turn}}});
 }
 if(method==='thread/turns/list'){
   const items=[{type:'userMessage',clientId}];
   if(p.itemsView==='full'&&turn==='first'){
     items.push(ask);
     if(mode==='desktop-change'&&ended)items.push({type:'userMessage',clientId:'other'});
     if(started&&desktop)ended=true;
   }
   if(inputId)items.push({type:'userMessage',clientId:inputId});
   items.push({id:'msg_reply',type:'agentMessage',phase:'final_answer',text:answer || ''});
   result={data:!started?[]:[{id:turn,status:mode==='desktop-open'&&!answer?'interrupted':!desktop&&mode!=='continue'&&!ended&&!answer?'inProgress':'completed',items}]};
 }
 if(method==='turn/start'||method==='turn/steer'){
   if(mode==='desktop-open'&&method==='turn/steer'){
     assert.equal(p.threadId,'source');assert.equal(p.expectedTurnId,'first');
     send({id,error:{code:-1,message:'thread not found: source'}});continue;
   }
   assert.equal(p.threadId,'source');
   if(method==='turn/start'){assert.equal(p.sandboxPolicy.type,'workspaceWrite');assert.equal(p.approvalPolicy,'on-request');}
   if(mode==='race' && method==='turn/steer'){
     assert.ok(!ended);ended=true;send({id,error:{code:-1,message:'no active turn'}});continue;
   }
   if(!started++){
     assert.equal(p.input[0].text,'original job');
     clientId=p.clientUserMessageId;
     send({id,result:{turn:{id:turn}}});
     setTimeout(()=>{
       if(mode!=='continue')send({method:'item/completed',params:{threadId:'source',turnId:turn,item:ask}});
       else send({method:'turn/completed',params:{threadId:'source',turn:{id:turn}}});
     },40);
     continue;
   }
   assert.equal(started,2);assert.equal(p.input.length,1);
   assert.ok(p.input[0].text.includes('Blue'));assert.ok(!p.input[0].text.includes('original job'));
   if(mode==='steer'){
     assert.equal(method,'turn/steer');assert.equal(p.expectedTurnId,turn);
     inputId=p.clientUserMessageId;
   }else{
     assert.equal(method,'turn/start');assert.equal(p.clientUserMessageId,clientId+':answer:first');
     clientId=p.clientUserMessageId;turn='second';
   }
   answer='Blue';result={turn:{id:turn}};
   send({method:'turn/completed',params:{threadId:'source',turn:{id:turn}}});
 }
 send({id,result});
}
process.exit();`;

for (const mode of [
  'recover',
  'timeout',
  'auth',
  'locked',
  'steer',
  'continue',
  'race',
  'desktop',
  'desktop-open',
  'desktop-change',
]) {
  const desktop = mode.startsWith('desktop');
  test('Codex handles async question via ' + mode, { timeout: 15000 }, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ac-branch-rpc-'));
    const previous = process.env.NODE_OPTIONS;
    t.after(() => {
      if (previous === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const file = path.join(dir, 'simulate.mjs');
    writeFileSync(file, simulation);
    process.env.NODE_OPTIONS = '--import=' + pathToFileURL(file).href + '#' + mode;
    const accountKey = await codexAccountKey({ call: async <T>() => account as T });
    const events: string[] = [];
    const result = await new CodexRun().submit(process.execPath, {
      binding: { nativeSessionId: 'source', projectPath: process.cwd() } as SubmitDeliveryInput['binding'],
      nativeOutput: true,
      deliveryId: 'del_test',
      roomId: 'room',
      recipientDisplayName: 'Coding',
      authorDisplayName: 'Me',
      envelopeText: 'original job',
      promptText: 'original job',
      isDemo: false,
      codexProject: desktop ? undefined : { projectId: 'project', roots: [process.cwd()], accountKey },
      onCodexWait: (reason) => {
        if (reason === 'codex_network') events.push(reason);
      },
      canSubmit: () => {
        events.push('commit');
        return true;
      },
      recordCodexInput: (turn) => {
        events.push('steer ' + turn);
        return true;
      },
      continueCodex: (turn) => {
        events.push('continue ' + turn);
        return true;
      },
      onRunning: (turn) => {
        if (turn) events.push(turn);
      },
      interaction: async (req) => {
        assert.equal(req.questions.length, 1);
        const q = req.questions[0];
        assert.deepEqual(JSON.parse(q.id), ['request_user_input_async', 'call_color', 0]);
        events.push(q.question);
        return { answers: { [q.id]: ['Blue'] } };
      },
    });
    if (mode === 'timeout' || mode === 'auth') {
      assert.equal(result.state, 'failed');
      assert.equal(result.reasonCode, mode === 'auth' ? 'codex_auth' : 'codex_network');
      assert.deepEqual(events, mode === 'auth' ? [] : ['codex_network']);
      return;
    }
    if (mode === 'recover') assert.equal(events.shift(), 'codex_network');
    if (mode === 'locked') {
      assert.equal(result.state, 'failed');
      assert.match(result.errorText ?? '', /未发送/);
      assert.deepEqual(events, []);
      return;
    }
    if (mode === 'desktop-change') {
      assert.equal(result.state, 'ambiguous');
      assert.deepEqual(events, ['commit', 'first', 'Color?']);
      return;
    }
    assert.equal(result.state, 'candidate', result.errorText ?? '');
    assert.equal(result.immediateReplyText, 'Blue');
    assert.deepEqual(events, [
      'commit',
      'first',
      'Color?',
      ...((!desktop && mode !== 'continue') || mode === 'desktop-open' ? ['steer first'] : []),
      ...(mode !== 'steer' && mode !== 'recover' ? ['continue first', 'second'] : []),
    ]);
  });
}

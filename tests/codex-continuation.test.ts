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
const mode=new URL(import.meta.url).hash.slice(1);
const thread={id:'source',model:'model1',reasoningEffort:null,projectId:'project',cwd:process.cwd(),status:{type:'idle'}};
const roots=[thread.cwd], ask={id:'call_color',type:'agentMessage',phase:'final_answer',delivery:'async',
  questions:[{title:'Color?',options:['Red','Blue']}],text:'Color?'};
const send=msg=>console.log(JSON.stringify(msg));
let ended=false,started=0,answer,clientId,turn='first',inputId;
for await (const line of createInterface({input:process.stdin})){
 const {id,method,params:p}=JSON.parse(line);
 if (id==null) continue;
 let result={};
 if(method==='thread/list')result={data:[thread]};
 if(method==='thread/read')result={thread};
 if(method==='project/read')result={project:{id:'project',roots:[{path:thread.cwd}]}};
 if(method==='account/read')result=${JSON.stringify(account)};
 if(method==='thread/resume'){
   send({id,error:{code:-1,message:'already has an active writer'}});continue;
 }
 if(method==='thread/fork'){
   assert.equal(p.model,thread.model);assert.equal(p.config?.model_reasoning_effort,undefined);
   assert.equal(p.sandbox,'workspace-write');assert.deepEqual(p.runtimeWorkspaceRoots,roots);
   result={thread:{...thread,id:'branch',forkedFromId:thread.id},sandbox:{type:'workspaceWrite'},model:thread.model,runtimeWorkspaceRoots:roots};
 }
 if(method==='thread/queue/list')result={data:[]};
 if(method==='thread/turns/list'){
   const items=[{type:'userMessage',clientId}];
   if(p.itemsView==='full'&&turn==='first')items.push(ask);
   if(inputId)items.push({type:'userMessage',clientId:inputId});
   items.push({id:'msg_reply',type:'agentMessage',phase:'final_answer',text:answer || ''});
   result={data:!started?[]:[{id:turn,status:mode!=='continue'&&!ended&&!answer?'inProgress':'completed',items}]};
 }
 if(method==='turn/start'||method==='turn/steer'){
   assert.equal(p.threadId,'branch');
   if(method==='turn/start')assert.equal(p.sandboxPolicy.type,'workspaceWrite');
   if(mode==='race' && method==='turn/steer'){
     assert.ok(!ended);ended=true;send({id,error:{code:-1,message:'no active turn'}});continue;
   }
   if(!started++){
     assert.equal(p.input[0].text,'original job');
     clientId=p.clientUserMessageId;
     send({id,result:{turn:{id:turn}}});
     setTimeout(()=>{
       if(mode!=='continue')send({method:'item/completed',params:{threadId:'branch',turnId:turn,item:ask}});
       else send({method:'turn/completed',params:{threadId:'branch',turn:{id:turn}}});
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
   send({method:'turn/completed',params:{threadId:'branch',turn:{id:turn}}});
 }
 send({id,result});
}
process.exit();`;

for (const mode of ['steer', 'continue', 'race']) {
  test('writable Codex branch handles async question via ' + mode, { timeout: 15000 }, async (t) => {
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
      codexProject: { projectId: 'project', roots: [process.cwd()], accountKey },
      adoptCodexBranch: (id) => {
        events.push(id);
        return true;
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
      onRunning: (turn) => events.push(turn!),
      interaction: async (req) => {
        assert.equal(req.questions.length, 1);
        const q = req.questions[0];
        assert.deepEqual(JSON.parse(q.id), ['request_user_input_async', 'call_color', 0]);
        events.push(q.question);
        return { answers: { [q.id]: ['Blue'] } };
      },
    });
    assert.equal(result.state, 'candidate', result.errorText ?? '');
    assert.equal(result.immediateReplyText, 'Blue');
    assert.deepEqual(events, [
      'branch',
      'commit',
      'first',
      'Color?',
      ...(mode !== 'continue' ? ['steer first'] : []),
      ...(mode !== 'steer' ? ['continue first', 'second'] : []),
    ]);
  });
}

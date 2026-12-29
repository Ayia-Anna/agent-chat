import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { InteractionAnswer } from '@agent-chat/shared';
import { pathToFileURL } from 'node:url';
import { setImmediate } from 'node:timers/promises';
import { AdapterRegistry, RoomScheduler, RoomStore, openDatabase } from '../packages/server/src/index.ts';
import { answerInteraction, listInteractions } from '../packages/server/src/interactions.ts';
import { CodexQuestions } from '../packages/server/src/adapters/codex-questions.ts';
import { CodexRun } from '../packages/server/src/adapters/codex-rpc.ts';
import type { SubmitDeliveryInput } from '../packages/server/src/adapters/types.ts';

const params = { threadId: 'thread', turnId: 'turn', itemId: 'tool' };
const userRequest = {
  id: 4,
  method: 'item/tool/requestUserInput',
  params: {
    ...params,
    questions: [
      { id: 'database', header: 'DB', question: 'Which DB?', isOther: true, options: [{ label: 'SQLite' }] },
    ],
  },
};
test('Codex reverse RPC handles prompts and once-only decisions on the exact owned turn', async () => {
  const calls: string[] = [];
  const questions = new CodexQuestions(
    'thread',
    () => 'turn',
    async (req): Promise<InteractionAnswer> => {
      calls.push(req.kind);
      if (req.kind === 'approval') return { answers: { decision: ['仅本次允许'] } };
      assert.equal(req.questions[0].allowText, true);
      return { answers: { database: ['custom'] } };
    },
  );
  assert.equal(
    await questions.handle({ ...userRequest, params: { ...userRequest.params, turnId: 'other' } }),
    undefined,
  );
  assert.deepEqual(await questions.handle(userRequest), { answers: { database: { answers: ['custom'] } } });
  assert.deepEqual(
    await questions.handle({
      id: 5,
      method: 'item/fileChange/requestApproval',
      params: { ...params, reason: 'patch' },
    }),
    { decision: 'accept' },
  );
  const permissions = { network: { enabled: true } };
  assert.deepEqual(
    await questions.handle({
      id: 6,
      method: 'item/permissions/requestApproval',
      params: { ...params, permissions },
    }),
    { permissions, scope: 'turn' },
  );
  assert.deepEqual(
    await questions.handle({
      id: 7,
      method: 'item/commandExecution/requestApproval',
      params: { ...params, command: 'pwd', availableDecisions: ['acceptForSession', 'decline'] },
    }),
    { decision: 'decline' },
  );
  assert.equal(
    await questions.handle({ ...userRequest, params: { ...userRequest.params, threadId: 'other' } }),
    undefined,
  );
  assert.deepEqual(calls, ['question', 'approval', 'approval']);
});

test('Codex native dismissal and turn completion invalidate pending questions', async () => {
  for (const resolved of [true, false]) {
    let status: AbortSignal | undefined;
    const questions = new CodexQuestions(
      'thread',
      () => 'turn',
      async (_, signal) => {
        status = signal;
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
        return { answers: { database: ['expired'] } };
      },
    );
    const pending = questions.handle(userRequest);
    await setImmediate();
    assert.equal(status?.aborted, false);
    questions.observe(
      resolved
        ? { method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: userRequest.id } }
        : { method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn' } } },
    );
    assert.equal(status?.aborted, true);
    assert.deepEqual(await pending, { answers: {} });
  }
});

test(
  'Codex handles its own prompt but only signals desktop-owned requests',
  { timeout: 12000 },
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-chat-codex-ask-'));
    const previous = process.env.NODE_OPTIONS;
    const file = path.join(dir, 'rpc.mjs');
    t.after(() => {
      if (previous === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    writeFileSync(
      file,
      `
    import {createInterface} from 'node:readline';
    const thread={id:'thread',cwd:process.cwd(),status:{type:'idle'}};
    const desktop=new URL(import.meta.url).hash==='#desktop';
    let submitted,answer;
    const send=msg=>console.log(JSON.stringify(msg));
    for await(const line of createInterface({input:process.stdin})){
      const {id,method,params,result}=JSON.parse(line);
      if(id==null)continue;
      if(!method){
        if(id!==4||result?.answers?.database?.answers?.[0]!=='SQLite')process.exit(1);
        answer='done';
        send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn'}}});
        continue;
      }
      if(method==='turn/start'){
        if(desktop||submitted)process.exit(1);
        submitted=params.clientUserMessageId;
        send({id,result:{turn:{id:'turn'}}});
        send(${JSON.stringify(userRequest)});
        continue;
      }
      if(desktop&&method==='thread/resume'){
        send({id,error:{code:-1,message:'Thread already has an active writer'}});
        continue;
      }
      if(desktop&&method==='thread/queue/add'){
        if(submitted)process.exit(1);
        submitted=params.clientUserMessageId;
        send({id,result:{queuedSubmission:{id:'queued',clientUserMessageId:submitted}}});
        continue;
      }
      if(desktop&&submitted&&method==='thread/read'){
        send({id,result:{thread:{...thread,status:{type:'active',activeFlags:['waitingOnUserInput']}}}});
        answer='desktop';
        send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn'}}});
        continue;
      }
      let data={};
      if(method==='thread/list')data={data:[thread]};
      if(method==='thread/read')data={thread};
      if(method==='thread/resume')data={thread,sandbox:{type:'workspaceWrite'}};
      if(method==='thread/queue/list')data={data:[]};
      if(method==='thread/turns/list')data={data:submitted?[{id:'turn',status:answer?'completed':'inProgress',items:[
        {type:'userMessage',clientId:submitted},{type:'agentMessage',phase:'final_answer',text:answer}
      ]}]:[]};
      send({id,result:data});
    }
    process.exit();
  `,
    );
    process.env.NODE_OPTIONS = '--import=' + pathToFileURL(file).href;
    const input: SubmitDeliveryInput = {
      binding: { nativeSessionId: 'thread', projectPath: process.cwd() } as SubmitDeliveryInput['binding'],
      nativeOutput: true,
      envelopeText: 'test',
      deliveryId: 'demo',
      roomId: 'room',
      authorDisplayName: 'Owner',
      recipientDisplayName: 'Codex',
      promptText: 'test',
      isDemo: false,
      interaction: async () => ({ answers: { database: ['SQLite'] } }),
    };
    const result = await new CodexRun().submit(process.execPath, input);
    assert.equal(result.immediateReplyText, 'done');
    process.env.NODE_OPTIONS += '#desktop';
    const waiting: unknown[] = [];
    const desktop = await new CodexRun().submit(process.execPath, {
      ...input,
      externalInteraction: (status) => waiting.push(status),
      interaction: async () => assert.fail('desktop owns the request'),
    });
    assert.equal(desktop.immediateReplyText, 'desktop');
    assert.deepEqual(waiting, ['question']);
  },
);

test('OpenCode associated forms and permissions survive service restart, reply once and ignore foreign tools', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-chat-oc-ask-'));
  const open = () => {
    const store = new RoomStore(openDatabase(path.join(dir, 'test.db')));
    const adapters = new AdapterRegistry();
    return { store, adapters, scheduler: new RoomScheduler(store, adapters) };
  };
  let app = open();
  t.after(() => {
    app.store.db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const roomId = app.store.createRoom({ name: 'test', mode: 'live', projectName: '', budgetTotal: 2 }).id;
  const binding = app.store.upsertBinding({
    product: 'opencode',
    surface: 'test',
    nativeSessionId: 'session',
    projectPath: dir,
    nativeTitle: 'test',
    displayName: 'test',
    origin: 'original',
    onlineState: 'auto_reply',
    isDemo: false,
    capabilities: {
      discover: 'list',
      deliver: 'http_v2',
      wake: 'unverified',
      reply: 'http_poll',
      stream: false,
      cancel: 'queue_only',
      idempotentSend: true,
      toolIsolation: 'host_policy',
    },
  });
  app.store.addMembersBatch(roomId, [{ bindingId: binding.id }]);
  const member = app.store.listMembers(roomId).find((m) => m.bindingId)!;
  let prompt = '';
  const replies: unknown[] = [];
  const form = {
    id: 'frm_1',
    sessionID: 'session',
    title: 'Pick',
    metadata: { kind: 'question', tool: { messageID: 'a1', id: 'tool' } },
    fields: [
      { key: 'q0', type: 'string', title: 'Choose', options: [{ value: 'value', label: 'label' }] },
      {
        key: 'q1',
        type: 'multiselect',
        title: 'Pick more',
        custom: true,
        options: [{ value: 'a', label: 'A' }],
      },
    ],
  };
  const approval = {
    id: 'per_1',
    sessionID: 'session',
    action: 'read',
    resources: ['source'],
    source: { type: 'tool', messageID: 'a1', id: 'tool' },
  };
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/prompt')) {
      assert.equal(prompt, '');
      prompt = JSON.parse(String(opts.body)).id;
      return Response.json({});
    }
    if (pathname.endsWith('/reply')) {
      replies.push([pathname, JSON.parse(String(opts.body))]);
      return new Response(null, { status: 204 });
    }
    if (pathname.endsWith('/inbox')) return Response.json({ data: [] });
    if (pathname.endsWith('/message'))
      return Response.json({
        data: [
          { type: 'assistant', id: 'a1', content: [{ type: 'tool', id: 'tool' }] },
          { type: 'user', id: prompt },
        ],
      });
    if (pathname.endsWith('/form'))
      return Response.json({
        data: replies.length ? [] : [form, { ...form, id: 'frm_2', sessionID: 'foreign' }],
      });
    if (pathname.endsWith('/permission'))
      return Response.json({
        data: replies.length
          ? []
          : [approval, { ...approval, id: 'per_2', source: { ...approval.source, messageID: 'old' } }],
      });
    throw Error('Unexpected endpoint ' + url);
  });
  const sent = app.scheduler.sendMessage({
    roomId,
    mode: 'mention',
    text: 'test',
    responderMemberIds: [member.memberId],
  });
  assert.ok(sent.ok, sent.error);
  await app.scheduler.drain();
  await app.scheduler.pollNativeReplies();
  const rows = listInteractions(app.store, roomId);
  assert.equal(rows.length, 2);
  const q = rows.find((r) => r.kind === 'question')!;
  const auth = rows.find((r) => r.kind === 'approval')!;
  assert.ok(answerInteraction(app.store, q.id, { answers: { q0: ['label'], q1: ['A', 'custom'] } }));
  app.scheduler.detach();
  app.store.db.close();
  app = open();
  app.scheduler.reconcileOnStartup();
  assert.deepEqual(
    listInteractions(app.store, roomId).map((r) => r.id),
    [auth.id],
  );
  assert.ok(answerInteraction(app.store, auth.id, { answers: { decision: ['仅本次允许'] } }));
  await app.scheduler.pollNativeReplies();
  await app.scheduler.pollNativeReplies();
  assert.equal(replies.length, 2);
  assert.deepEqual(replies.sort(), [
    ['/api/session/session/form/frm_1/reply', { answer: { q0: 'value', q1: ['a', 'custom'] } }],
    ['/api/session/session/permission/per_1/reply', { decision: 'once' }],
  ]);
  assert.equal(listInteractions(app.store, roomId).length, 0);
  assert.equal(app.store.getRoom(roomId)?.budgetRemaining, 1);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CodexRun, matchCodexTurn, collectCodexTurn } from '../packages/server/src/adapters/codex-rpc.ts';
import { openDatabase, RoomStore, AdapterRegistry, RoomScheduler } from '../packages/server/src/index.ts';

const id = 'agent-chat-del_test';
const user = { type: 'userMessage', clientId: id };
const answer = { type: 'agentMessage', phase: 'final_answer', text: 'public' };
const turn = {
  id: 'turn-a',
  status: 'completed',
  items: [
    user,
    { type: 'reasoning', text: 'private' },
    { type: 'agentMessage', phase: 'commentary', text: 'interim' },
    answer,
  ],
};

test('Desktop writer: interrupted without an end timestamp is still open', () => {
  for (const items of [[user], [user, answer]]) {
    const transient = { ...turn, status: 'interrupted', completedAt: null, items };
    assert.equal(matchCodexTurn([transient], id).state, 'running');
    assert.equal(matchCodexTurn([{ ...transient, completedAt: 123 }], id).state, 'failed');
  }
  assert.deepEqual(matchCodexTurn([turn], id), {
    state: 'candidate',
    nativeTurnId: 'turn-a',
    immediateReplyText: 'public',
  });
});

test('Codex ignores private history, foreign turns, mixed prompts and multiple final answers', () => {
  const foreign = {
    ...turn,
    id: 'other',
    items: [
      { type: 'userMessage', clientId: 'foreign' },
      { ...answer, text: 'foreign' },
    ],
  };
  assert.equal(matchCodexTurn([foreign], id).state, 'running');
  assert.equal(matchCodexTurn([foreign, turn], id).immediateReplyText, 'public');
  assert.equal(matchCodexTurn([turn], id, 'not-this-turn').state, 'ambiguous');
  for (const items of [
    [user, answer, answer],
    [user, foreign.items[0], answer],
    [user, { ...answer, phase: 'partial_answer' }],
  ]) {
    assert.equal(matchCodexTurn([{ ...turn, items }], id).state, 'ambiguous');
  }
  assert.equal(matchCodexTurn([turn, turn], id).state, 'ambiguous');
});

test('Crash during Codex turn recovers the exact native delivery without resending', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const store = new RoomStore(db),
    adapters = new AdapterRegistry(),
    scheduler = new RoomScheduler(store, adapters);
  const binding = store.upsertBinding({
    product: 'codex',
    surface: 'codex-desktop',
    nativeSessionId: 'fixture',
    projectPath: 'E:/test',
    nativeTitle: 'fixture',
    displayName: 'cx',
    origin: 'original',
    onlineState: 'auto_reply',
    isDemo: false,
    capabilities: {
      discover: 'list',
      deliver: 'app_server',
      wake: 'verified',
      reply: 'native_turn',
      stream: false,
      cancel: 'protocol',
      idempotentSend: false,
      toolIsolation: 'host_policy',
    },
  });
  const roomId = store.createRoom({ name: 'test', projectName: '', mode: 'live' }).id;
  store.addMembersBatch(roomId, [{ bindingId: binding.id }]);
  const member = store.listMembers(roomId, false).find((m) => m.bindingId)!;
  let calls = 0;
  adapters.codex.submit = async (input) => {
    calls++;
    input.onRunning?.('native');
    return { state: 'running', nativeTurnId: 'native', nativeRequestId: 'agent-chat-' + input.deliveryId };
  };
  const m = scheduler.sendMessage({
    roomId,
    text: 'test',
    mode: 'mention',
    responderMemberIds: [member.memberId],
    confirmedPreview: true,
  });
  await scheduler.drain();
  const deliveryId = m.deliveries![0].id;
  assert.equal(scheduler.reconcileOnStartup().markedUnknown, 1);
  let poll = 0;
  adapters.codex.reconcile = async (b, d, r) => {
    poll++;
    if (poll === 1) return { state: 'running' }; // no match yet
    if (poll === 2) return { state: 'running', nativeTurnId: 'native' };
    if (poll === 3) return { state: 'unknown_submit' }; // transient RPC failure
    assert.equal(b.id, binding.id);
    assert.equal(r, 'agent-chat-' + deliveryId);
    assert.equal(d, deliveryId);
    return { state: 'candidate', nativeTurnId: 'native', replyText: 'recovered' };
  };
  await scheduler.pollNativeReplies();
  assert.equal(store.getDelivery(deliveryId)?.state, 'unknown_submit');
  await scheduler.pollNativeReplies();
  assert.equal(store.getDelivery(deliveryId)?.state, 'running');
  assert.equal(store.getDelivery(deliveryId)?.errorText, null);
  await scheduler.pollNativeReplies();
  assert.equal(store.getDelivery(deliveryId)?.state, 'running');
  await scheduler.pollNativeReplies();
  await scheduler.pollNativeReplies();
  assert.equal(poll, 4);
  assert.equal(calls, 1);
  assert.deepEqual(
    store.listMessages(roomId).map((m) => m.text),
    ['test', 'recovered'],
  );
  assert.equal(store.getDelivery(deliveryId)?.nativeTurnId, 'native');
});

import { currentThread } from '../packages/server/src/adapters/codex-rpc.ts';

test('T01 T04 require current account and original project, reject missing capabilities', async () => {
  const client = {
    async call<T>(method: string, args: Record<string, unknown>) {
      assert.equal(method, 'thread/list');
      assert.equal(args.currentAccountOnly, true);
      return (
        args.cursor
          ? {
              data: [
                { id: 'a', cwd: 'E:/Repo' },
                { id: 'child', parentThreadId: 'a' },
              ],
            }
          : { data: [], nextCursor: 'next' }
      ) as T;
    },
  };
  assert.equal(await currentThread(client, 'a', 'E:/Repo'), true);
  assert.equal(await currentThread(client, 'a', 'E:/Other'), false);
  assert.equal(await currentThread(client, 'child'), false);
  assert.equal(await currentThread(client, 'missing'), false);
  await assert.rejects(
    currentThread(
      {
        call: async () => {
          throw Error('unsupported');
        },
      },
      'a',
    ),
  );
});

test(
  'Codex desktop reconnect beyond the queue deadline keeps the original turn',
  { timeout: 10000 },
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'codex-reconnect-'));
    const file = path.join(dir, 'rpc.mjs');
    const previous = process.env.NODE_OPTIONS;
    t.after(() => {
      if (previous === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    writeFileSync(
      file,
      `
    import {createInterface} from 'node:readline';
    const thread={id:'desktop',cwd:process.cwd(),status:{type:'idle'}};
    let queued,reads=0;
    for await(const line of createInterface({input:process.stdin})){
      const {id,method,params}=JSON.parse(line);
      if(id==null)continue;
      let result={},error;
      if(method==='thread/list')result={data:[thread]};
      if(method==='thread/read')result={thread};
      if(method==='thread/queue/list')result={data:[]};
      if(method==='thread/resume')error={message:'already has an active writer'};
      if(method==='thread/queue/add'){
        if(queued)throw Error('duplicate prompt');
        queued=params.clientUserMessageId;
        result={queuedSubmission:{id:'q',clientUserMessageId:queued}};
      }
      if(method==='thread/turns/list'){
        if(!queued)result={data:[]};
        else {
          const complete=++reads>=3;
          const items=[{type:'userMessage',clientId:queued}];
          if(complete)items.push({type:'agentMessage',phase:'final_answer',text:'final'});
          result={data:[{id:'same',status:complete?'completed':'interrupted',completedAt:complete?42:null,items}]};
        }
      }
      console.log(JSON.stringify({id,result,error}));
    }
    process.exit();
  `,
    );
    process.env.NODE_OPTIONS = '--import=' + pathToFileURL(file).href;
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    const seen: (string | undefined)[] = [];
    const result = await new CodexRun().submit(process.execPath, {
      binding: { nativeSessionId: 'desktop', projectPath: process.cwd() },
      nativeOutput: true,
      deliveryId: 'test',
      envelopeText: 'test',
      onRunning: (id?: string) => {
        seen.push(id);
        if (id) now += 120000;
      },
    } as import('../packages/server/src/adapters/types.ts').SubmitDeliveryInput);
    assert.deepEqual(seen, [undefined, 'same']);
    assert.equal(result.state, 'candidate');
    assert.equal(result.nativeTurnId, 'same');
    assert.equal(result.immediateReplyText, 'final');
  },
);

test('Codex matches only same-turn authorized supplements and the exact desktop final message', async () => {
  const extra = { type: 'userMessage', clientId: 'agent-chat-del_extra' };
  const progress = { ...answer, id: 'call_example', text: 'progress' };
  const final = { ...answer, id: 'msg_exact' };
  const client = {
    call: async <T>(_method: string, params: Record<string, unknown>) => {
      const items = params.itemsView === 'full' ? [user, extra, progress, final] : [user, extra, final];
      return { data: [{ ...turn, items }] } as T;
    },
  };
  assert.equal((await collectCodexTurn(client, 'thread', id)).state, 'ambiguous');
  const result = await collectCodexTurn(client, 'thread', id, turn.id, false, ['del_extra']);
  assert.equal(result.immediateReplyText, 'public');
  assert.equal(result.state, 'candidate');
  progress.id = 'msg_other';
  assert.equal(
    (await collectCodexTurn(client, 'thread', id, turn.id, false, ['del_extra'])).state,
    'ambiguous',
  );
});

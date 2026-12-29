import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import type { InteractionRequest } from '@agent-chat/shared';
import {
  RoomStore,
  RoomScheduler,
  AdapterRegistry,
  AgentChatMcpHandler,
  createHttpServer,
  openDatabase,
} from '../packages/server/src/index.ts';
import {
  answerInteraction,
  closeInteraction,
  ensureInteraction,
  expireMissing,
  listInteractions,
  requestInteraction,
} from '../packages/server/src/interactions.ts';
import { takeAlerts } from '../packages/server/src/desktop-alerts.ts';
import { interactionLink } from '../packages/server/src/routes/interactions.ts';

test('open a native question only with a recognized thread or session link', () => {
  assert.equal(interactionLink('codex', '123-ab_cd'), 'codex://threads/123-ab_cd');
  assert.equal(interactionLink('opencode', 'ses_example-1'), 'opencode://session/ses_example-1');
  assert.equal(interactionLink('opencode', 'ses_example?prompt=abc'), null);
  assert.equal(interactionLink('opencode', 'ses..other'), null);
  assert.equal(interactionLink('codex', 'thread/other'), null);
  assert.equal(interactionLink('antigravity', 'open'), null);
});

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-interaction-'));
  const file = path.join(root, 'room.sqlite');
  const connections: RoomStore[] = [];
  function open() {
    const store = new RoomStore(openDatabase(file));
    connections.push(store);
    return store;
  }
  t.after(() => {
    for (const { db } of connections) if (db.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  });
  const store = open();
  const adapters = new AdapterRegistry();
  const scheduler = new RoomScheduler(store, adapters);
  const roomId = store.createRoom({ name: 'team', projectName: '', mode: 'live', budgetTotal: 7 }).id;
  const binding = store.upsertBinding({
    product: 'codex',
    surface: 'test',
    nativeSessionId: 'test-session',
    nativeTitle: 'test',
    displayName: 'assistant',
    projectPath: root,
    origin: 'original',
    onlineState: 'auto_reply',
    isDemo: false,
    capabilities: {
      discover: 'pair',
      deliver: 'sidecar',
      wake: 'unverified',
      reply: 'explicit_mcp',
      stream: false,
      cancel: 'manual',
      idempotentSend: false,
      toolIsolation: 'host_policy',
    },
  });
  store.addMembersBatch(roomId, [{ bindingId: binding.id }]);
  const seat = store.listMembers(roomId, false).find((m) => m.bindingId)!;
  adapters.codex.submit = async (input) => ({
    state: 'running',
    nativeRequestId: 'agent-chat-' + input.deliveryId,
    nativeTurnId: 'turn',
  });
  const sent = scheduler.sendMessage({
    roomId,
    mode: 'mention',
    text: 'request',
    responderMemberIds: [seat.memberId],
  });
  assert.ok(sent.ok, sent.error);
  await scheduler.drain();
  const id = sent.deliveries![0].id;
  assert.equal(store.getDelivery(id)?.state, 'running');
  async function serve(current: RoomStore) {
    const service = new RoomScheduler(current, adapters);
    const mcp = new AgentChatMcpHandler(current, service);
    const http = createHttpServer(current, service, adapters, mcp, { port: 0 });
    const { url } = await http.listen();
    const call = (route: string, body?: unknown, token = http.bearerToken) =>
      fetch(url + '/v1/' + route, {
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
      });
    return {
      call,
      http,
      close: async () => {
        await http.close();
        service.detach();
        current.db.close();
      },
    };
  }
  return {
    store,
    file,
    root,
    open,
    serve,
    scheduler,
    id,
    roomId,
    seat,
    binding,
    route: 'rooms/' + roomId + '/interactions',
  };
}

const prompt: InteractionRequest = {
  kind: 'question',
  canSkip: true,
  questions: [
    { id: 'q', question: 'Select one', options: [{ label: 'SQLite' }, { label: 'Other' }] },
    {
      id: 'q2',
      question: 'Select many',
      multiple: true,
      allowText: true,
      options: [{ label: 'B' }, { label: 'C' }],
    },
  ],
};

test('a worker asks while Chat is closed, then receives one private response after restart', async (t) => {
  const { store, id, roomId, file, root, open, serve, route } = await fixture(t);
  const service = await serve(store);
  await service.close();
  const done = path.join(root, 'ok');
  const worker = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import fs from 'node:fs';
    import {RoomStore,openDatabase} from './packages/server/src/index.ts';
    import {requestInteraction} from './packages/server/src/interactions.ts';
    const db=openDatabase(process.argv[1]);
    const answer=await requestInteraction(new RoomStore(db),process.argv[2],{
      kind:'question',canSkip:false,questions:[{id:'secret',question:'private prompt',secret:true}]
    },AbortSignal.timeout(14000));
    if(answer?.answers?.secret?.[0]==='private answer') fs.writeFileSync(process.argv[3],'ok');
    db.close();
  `,
      file,
      id,
      done,
    ],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const exit = once(worker, 'exit');
  let current: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    const ui = open();
    for (let i = 0; i < 140 && !listInteractions(ui, roomId).length && worker.exitCode === null; i++)
      await wait(50);
    const [card] = listInteractions(ui, roomId);
    assert.ok(card);
    current = await serve(ui);
    const { call, http } = current;
    const target = 'interactions/' + card.id + '/answer';
    assert.equal((await call(route, undefined, http.mcpToken)).status, 401);
    assert.equal((await call(target, { skip: true }, http.mcpToken)).status, 401);
    const visible = (await (await call(route)).json()) as { interactions: unknown[] };
    assert.deepEqual(visible.interactions, [card]);
    assert.equal(card.deliveryId, id);
    assert.equal(card.seq, 1);
    assert.equal(card.nativeSessionId, 'test-session');
    const tray = takeAlerts(ui);
    assert.equal(tray?.latest?.messageId, card.messageId);
    assert.doesNotMatch(JSON.stringify(tray), /private prompt/);
    assert.equal(takeAlerts(ui), null);
    assert.equal((await call(target, { skip: true })).status, 400);
    const submissions = await Promise.all(
      [1, 2].map(() => call(target, { answers: { secret: ['private answer'] } })),
    );
    assert.deepEqual(submissions.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await exit)[0], 0);
    assert.equal(fs.readFileSync(done, 'utf8'), 'ok');
    assert.deepEqual(listInteractions(ui, roomId), []);
    assert.equal(ui.getRoom(roomId)?.budgetRemaining, 6);
    assert.equal(ui.listMessages(roomId).length, 1);
    assert.equal(ui.db.prepare('SELECT COUNT(*) n FROM interactions').get()?.n, 0);
    for (const f of [file, file + '-wal'])
      if (fs.existsSync(f)) assert.ok(!fs.readFileSync(f).includes('private answer'));
    const events = ui.listEvents(roomId, 0, 200).filter((e) => e.eventType === 'interaction.updated');
    assert.ok(events.length >= 2);
    assert.doesNotMatch(JSON.stringify(events), /private prompt|private answer/);
  } finally {
    if (worker.exitCode === null) {
      worker.kill();
      await exit;
    }
    await current?.close();
  }
});

test('validation, replacement, host receipt retries and withdrawal use native request keys', async (t) => {
  const { store, id, roomId } = await fixture(t);
  ensureInteraction(store, id, 'q-1', prompt);
  ensureInteraction(store, id, 'q-1', prompt);
  const [first] = listInteractions(store, roomId);
  assert.equal(listInteractions(store, roomId).length, 1);
  const next = { ...prompt, canSkip: false };
  ensureInteraction(store, id, 'q-1', next);
  const [second] = listInteractions(store, roomId);
  assert.notEqual(second.id, first.id);
  assert.equal(answerInteraction(store, first.id, { skip: true }), false);
  assert.throws(() => answerInteraction(store, second.id, { answers: { q: ['X'], q2: ['B'] } }), RangeError);
  assert.throws(
    () => answerInteraction(store, second.id, { answers: { q: ['SQLite'], q2: ['D', 'E'] } }),
    RangeError,
  );
  assert.throws(() => answerInteraction(store, second.id, { answers: { q: ['SQLite'] } }), RangeError);
  const submission = { answers: { q: ['SQLite'], q2: ['B', 'C', 'custom'] } };
  assert.equal(answerInteraction(store, second.id, submission), true);
  assert.equal(answerInteraction(store, second.id, submission), false);
  assert.deepEqual(ensureInteraction(store, id, 'q-1', next), submission);
  assert.deepEqual(ensureInteraction(store, id, 'q-1', next), submission);
  closeInteraction(store, id, 'q-1');
  ensureInteraction(store, id, 'x-1', { ...prompt, kind: 'external', canSkip: false });
  ensureInteraction(store, id, 'q-2', prompt);
  expireMissing(store, id, 'q-', []);
  const remaining = listInteractions(store, roomId);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].kind, 'external');
  assert.throws(() => answerInteraction(store, remaining[0].id, submission), RangeError);
  expireMissing(store, id, 'x-', []);
  assert.deepEqual(listInteractions(store, roomId), []);
});

test('paused questions survive, a completed delivery cannot be answered, native abort removes stale questions', async (t) => {
  const { store, id, roomId, scheduler } = await fixture(t);
  const signal = new AbortController();
  const pending = requestInteraction(store, id, prompt, signal.signal);
  const [card] = listInteractions(store, roomId);
  scheduler.pauseRoom(roomId);
  assert.equal(answerInteraction(store, card.id, { skip: true }), false);
  assert.equal(takeAlerts(store), null);
  scheduler.resumeRoom(roomId);
  assert.equal(listInteractions(store, roomId)[0].id, card.id);
  signal.abort();
  assert.equal(await pending, undefined);
  assert.deepEqual(listInteractions(store, roomId), []);
  const waiting = requestInteraction(store, id, prompt);
  const [stale] = listInteractions(store, roomId);
  store.updateDeliveryState(id, { state: 'published' });
  assert.equal(await waiting, undefined);
  assert.equal(answerInteraction(store, stale.id, { skip: true }), false);
  assert.equal(takeAlerts(store), null);
});

test('one-time authorization rejects custom answers and is withdrawn on binding change', async (t) => {
  const { store, id, roomId, binding } = await fixture(t);
  const approval: InteractionRequest = {
    kind: 'approval',
    canSkip: false,
    questions: [{ id: 'approve', question: 'tool', options: [{ label: 'once' }, { label: 'decline' }] }],
  };
  const pending = requestInteraction(store, id, approval);
  const [card] = listInteractions(store, roomId);
  assert.throws(() => answerInteraction(store, card.id, { answers: { approve: ['always'] } }), RangeError);
  store.db.prepare('UPDATE bindings SET binding_epoch=binding_epoch+1 WHERE id=?').run(binding.id);
  assert.equal(answerInteraction(store, card.id, { answers: { approve: ['once'] } }), false);
  assert.equal(await pending, undefined);
});

test('two native prompts can be answered out of order without leaking hidden draft fields', async (t) => {
  const { store, id, roomId } = await fixture(t);
  const form: InteractionRequest = {
    kind: 'question',
    canSkip: true,
    description: 'form',
    questions: [
      { id: 'mode', question: 'Mode', options: [{ label: 'Manual' }, { label: 'Auto' }] },
      {
        id: 'n',
        question: 'How many?',
        inputType: 'integer',
        min: 1,
        max: 5,
        when: [{ key: 'mode', op: 'eq', value: 'Manual' }],
      },
      { id: 'note', question: 'Comment', optional: true },
    ],
  };
  ensureInteraction(store, id, 'left', form);
  const [first] = listInteractions(store, roomId);
  assert.equal(first.description, 'form');
  ensureInteraction(store, id, 'right', form);
  const second = listInteractions(store, roomId).find((item) => item.id !== first.id)!;
  for (const n of [[], ['2.5'], ['0'], ['6'], ['NaN']]) {
    assert.throws(
      () => answerInteraction(store, second.id, { answers: { mode: ['Manual'], n, note: [] } }),
      RangeError,
    );
  }
  const manual = { answers: { mode: ['Manual'], n: ['3'], note: ['comment'] } };
  assert.equal(answerInteraction(store, second.id, manual), true);
  assert.equal(ensureInteraction(store, id, 'left', form), undefined);
  assert.deepEqual(ensureInteraction(store, id, 'right', form), manual);
  const auto = { answers: { mode: ['Auto'], n: [], note: [] } };
  assert.throws(
    () => answerInteraction(store, first.id, { answers: { ...auto.answers, n: ['4'] } }),
    RangeError,
  );
  assert.equal(answerInteraction(store, first.id, auto), true);
  assert.deepEqual(ensureInteraction(store, id, 'left', form), auto);
  assert.deepEqual(listInteractions(store, roomId), []);
});

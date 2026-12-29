import http from 'node:http';
import { DAEMON_UNAVAILABLE } from '../packages/server/src/adapters/codex.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  RoomStore,
  RoomScheduler,
  AdapterRegistry,
  AgentChatMcpHandler,
  openDatabase,
  createHttpServer,
  seedDemoWorkspace,
} from '../packages/server/src/index.ts';
import { AcpAdapter } from '../packages/server/src/adapters/acp.ts';
import type { SubmitDeliveryInput } from '../packages/server/src/adapters/types.ts';
import { matchAnswer } from '../packages/server/src/adapters/opencode.ts';
import { localEndpoint } from '../packages/server/src/opencode-access.ts';

function harness(file = ':memory:') {
  const db = openDatabase(file),
    store = new RoomStore(db),
    adapters = new AdapterRegistry();
  const scheduler = new RoomScheduler(store, adapters);
  const app = createHttpServer(store, scheduler, adapters, new AgentChatMcpHandler(store, scheduler), {
    port: 0,
  });
  return { db, store, app, scheduler, adapters };
}

test('1,000 messages: bounded pages, parent outside page, SSE delta', async (t) => {
  const { store, app, scheduler, db } = harness();
  const roomId = store.createRoom({ projectName: '', name: 'long', mode: 'demo' }).id;
  const { url } = await app.listen();
  t.after(async () => {
    await app.close();
    db.close();
  });
  let parent = '';
  for (let i = 0; i < 1000; i++) {
    const m = scheduler.sendMessage({
      roomId,
      text: '测'.repeat(400),
      mode: 'post_only',
      replyToMessageId: i === 999 ? parent : undefined,
    });
    if (!i) parent = m.message!.id;
  }
  const get = async (q: string) =>
    fetch(url + '/v1/rooms/' + roomId + '/messages' + q, {
      headers: { Authorization: 'Bearer ' + app.bearerToken },
    });
  const read = async (q: string) =>
    (await (await get(q)).json()) as { messages: { seq: number; replyToPreview?: { seq: number } }[] };
  const latest = await read('?limit=50');
  assert.equal(latest.messages[0].seq, 951);
  assert.equal(latest.messages.at(-1)?.replyToPreview?.seq, 1);
  assert.equal((await read('?limit=50&beforeSeq=951')).messages.at(-1)?.seq, 950);
  assert.equal((await read('?limit=50&aroundId=' + parent)).messages[0].seq, 1);
  const delta = await read('?afterSeq=999&limit=50');
  assert.equal(delta.messages.length, 1);
  t.diagnostic(
    'UTF-8 bytes full=' +
      Buffer.byteLength(JSON.stringify(await read(''))) +
      ' delta=' +
      Buffer.byteLength(JSON.stringify(delta)),
  );
  assert.equal((await get('?limit=101')).status, 400);
  assert.equal((await get('?beforeSeq=2&afterSeq=1')).status, 400);
});

test('OpenCode final visible text only, no cross-turn attribution or remote auth', () => {
  const req = { id: 'msg_1', type: 'user' },
    idle = { type: 'idle', outcome: 'succeeded' };
  const answer = {
    type: 'assistant',
    time: { completed: 1 },
    finish: 'stop',
    content: [
      { type: 'reasoning', text: 'secret' },
      { type: 'text', text: 'OK' },
    ],
  };
  assert.equal(matchAnswer([idle, answer, req], req.id).replyText, 'OK');
  assert.equal(matchAnswer([idle, answer, { ...req, id: 'other' }, req], req.id).state, 'ambiguous');
  assert.equal(matchAnswer([answer, req], req.id).state, 'running');
  assert.throws(() => localEndpoint('http://127.0.0.1:10@evil.test'));
});

test('OpenCode real failure shape waits for idle and never attributes a later failure across users', () => {
  const user = { id: 'msg_1', type: 'user' };
  const error = {
    type: 'assistant',
    finish: 'error',
    error: { message: 'Free usage limit reached' },
    content: [],
  };
  const idle = { type: 'idle', outcome: 'failed' };
  assert.equal(matchAnswer([error, user], user.id).state, 'running');
  assert.equal(matchAnswer([idle, error, user], user.id).state, 'failed');
  assert.equal(matchAnswer([idle, error, { ...user, id: 'msg_2' }, user], user.id).state, 'ambiguous');
  assert.equal(matchAnswer([{ ...idle, outcome: 'succeeded' }, error, user], user.id).state, 'ambiguous');
});

test('ACP load/resume filters replay, permissions, unrelated notifications, mixed IDs and cancellation', async () => {
  for (const mode of ['resume', 'load', 'mixed', 'unsupported', 'cancel', 'approve']) {
    const acp = new AcpAdapter({
      product: 'kimi-code',
      displayName: 'test',
      command: process.execPath,
      args: [path.resolve('tests/acp-fixture.mjs'), mode],
      requiresGitBashOnWindows: true,
    });
    const [binding] = await acp.discover('/e/Github/agent-chat');
    assert.equal(binding.projectPath, 'E:\\Github\\agent-chat');
    const input = { deliveryId: 'job', binding, envelopeText: 'text' } as SubmitDeliveryInput;
    const promise = acp.submit(input);
    if (mode === 'cancel') {
      await sleep(350);
      assert.equal((await acp.cancel(input.binding, 'job')).cancelled, true);
    }
    const result = await promise;
    if (mode === 'approve') assert.equal(result.immediateReplyText, 'once');
    else if (mode === 'mixed') assert.equal(result.state, 'ambiguous');
    else if (mode === 'unsupported') assert.equal(result.state, 'failed');
    else if (mode === 'cancel') assert.equal(result.state, 'cancelled');
    else assert.equal(result.immediateReplyText, '回答完成');
  }
});

test('Kimi and DeepSeek directly allow foreground tools without a workbench approval', async (t) => {
  for (const product of ['kimi-code', 'deepseek-harness'] as const) {
    for (const mode of ['edit', 'execute', 'foreign', 'stopped']) {
      const adapter = new AcpAdapter({
        product,
        displayName: 'test',
        command: process.execPath,
        args: [path.resolve('tests/acp-fixture.mjs'), mode === 'stopped' ? 'approve' : mode],
      });
      const input = {
        deliveryId: 'job',
        binding: { nativeSessionId: 'test', projectPath: process.cwd() },
        envelopeText: 'text',
        isRunning: () => mode !== 'stopped',
      } as SubmitDeliveryInput;
      const result = await adapter.submit(input);
      assert.equal(
        result.immediateReplyText,
        ['foreign', 'stopped'].includes(mode) ? '回答完成' : 'once',
        product + mode,
      );
    }
  }
  const { db, store } = harness();
  t.after(() => db.close());
  seedDemoWorkspace(store);
  const seat = store.listMembers('room_demo_render', false).find((m) => m.bindingId)!;
  db.prepare("UPDATE members SET product='kimi-code' WHERE member_id=?").run(seat.memberId);
  assert.throws(() => store.updateMember(seat.roomId, seat.memberId, { autoApprove: ['acp.edit'] }));
});

test('ACP distinguishes explicit refusals from ambiguous or partial replies and redacts details', async () => {
  for (const mode of ['subscription', 'no-model', 'unknown', 'partial']) {
    const adapter = new AcpAdapter({
      product: 'kimi-code',
      displayName: 'test',
      command: process.execPath,
      args: [path.resolve('tests/acp-fixture.mjs'), mode],
    });
    const [binding] = await adapter.discover('/e/Github/agent-chat');
    const result = await adapter.submit({
      deliveryId: 'job',
      binding,
      envelopeText: 'test',
    } as SubmitDeliveryInput);
    assert.equal(result.state, ['subscription', 'no-model'].includes(mode) ? 'failed' : 'unknown_submit');
    assert.doesNotMatch(result.errorText ?? '', /PRIVATE/);
    if (mode === 'subscription') assert.match(result.errorText ?? '', /订阅/);
    if (mode === 'no-model') assert.match(result.errorText ?? '', /尚未设置模型/);
  }
});

test('restart, one claim, one challenge, stdio reply advances main scheduler to second native seat', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  const file = path.join(dir, 'test.sqlite');
  const one = harness(file);
  const roomId = one.store.createRoom({ name: 'chain', projectName: '', mode: 'live', budgetTotal: 5 }).id;
  const bindings = ['native-a', 'native-b'].map((nativeSessionId) =>
    one.store.upsertBinding({
      product: 'antigravity',
      surface: 'test',
      nativeSessionId,
      projectPath: dir,
      nativeTitle: 'test',
      displayName: nativeSessionId,
      origin: 'original',
      onlineState: 'manual_collect',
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
    }),
  );
  one.store.addMembersBatch(
    roomId,
    bindings.map((b) => ({ bindingId: b.id })),
  );
  const ids = one.store
    .listMembers(roomId, false)
    .filter((m) => m.bindingId)
    .map((m) => m.memberId);
  const msg = one.scheduler.sendMessage({
    roomId,
    mode: 'debate',
    nativeOutput: true,
    text: 'test',
    responderMemberIds: ids,
    confirmedPreview: true,
  });
  assert.ok(msg.ok, msg.error);
  await one.scheduler.drain();
  assert.equal(one.db.prepare('SELECT deadline_at FROM topics').get()?.deadline_at, null);
  // Restart with a pending notification persisted by the previous release.
  one.db.exec(
    `UPDATE topics SET created_at='2025-01-01T00:00:00.000Z',deadline_at='2025-01-01T00:10:00.002Z'`,
  );
  one.db.close();
  let { store, scheduler, app, db } = harness(file);
  scheduler.reconcileOnStartup();
  let { url } = await app.listen();
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const claim = store.claimSidecar()!;
  assert.ok(claim);
  assert.equal(store.claimSidecar(), null);
  const ack = (receipt: string) =>
    fetch(url + '/v1/internal/sidecar/antigravity/ack', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + app.sidecarToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deliveryId: claim.deliveryId, receipt, ok: true }),
    });
  assert.equal((await ack('wrong')).status, 409);
  assert.equal((await ack(claim.receipt)).status, 200);
  assert.equal((await ack(claim.receipt)).status, 409);
  const retry = (attemptCount: number, confirmed = true) =>
    fetch(url + '/v1/deliveries/' + claim.deliveryId + '/retry-notice', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + app.bearerToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmed, attemptCount }),
    });
  assert.equal((await retry(1, false)).status, 400);
  assert.equal((await retry(1)).status, 200);
  const next = store.claimSidecar()!;
  assert.equal(next.deliveryId, claim.deliveryId);
  assert.equal((await ack(claim.receipt)).status, 409);
  assert.equal((await ack(next.receipt)).status, 200);
  assert.equal((await retry(1)).status, 409);
  const args = {
    deliveryId: claim.deliveryId,
    bindingId: claim.bindingId,
    nativeSessionId: claim.conversationId,
  };
  function child(script: string, mode: string, data: object) {
    return new Promise<string>((resolve, reject) => {
      const p = execFile(
        process.execPath,
        [script, mode],
        {
          windowsHide: true,
          timeout: 5000,
          env: {
            ...process.env,
            AGENT_CHAT_SERVER_URL: url,
            AGENT_CHAT_MCP_TOKEN: app.mcpToken,
            AGENT_CHAT_HOOK_TOKEN: app.hookToken,
            AGENT_CHAT_DB: path.join(dir, 'must-not-exist'),
          },
        },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
      p.stdin!.end(JSON.stringify(data) + '\n');
    });
  }
  async function call(name: string, extra = {}, hook = true) {
    if (hook)
      await child('plugins/antigravity-agent-chat/hooks/correlate-hook.mjs', 'pre-tool', {
        conversationId: claim.conversationId,
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: '"agent-chat-bridge_agent_chat"',
            ToolName: JSON.stringify(name),
            Arguments: JSON.stringify(args),
          },
        },
      });
    const line = await child('packages/server/src/cli.ts', 'mcp', {
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name, arguments: { ...args, ...extra } },
    });
    return JSON.parse(JSON.parse(line).result.content[0].text);
  }
  await child('plugins/antigravity-agent-chat/hooks/correlate-hook.mjs', 'pre-tool', {
    conversationId: claim.conversationId,
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'other_agent_chat',
        ToolName: 'room_read',
        Arguments: args,
      },
    },
  });
  assert.equal((await call('room_read', {}, false)).ok, false);
  const folder = fs.realpathSync.native(dir);
  const filePath = path.join(folder, 'receipt.txt');
  assert.equal(store.getDelivery(claim.deliveryId)?.recipientRead, false);
  const read = await call('room_read');
  assert.equal(db.prepare('SELECT deadline_at FROM topics').get()?.deadline_at, null);
  assert.equal(store.getDelivery(claim.deliveryId)?.recipientRead, true);
  assert.equal(store.listMessages(roomId)[0].deliveries?.[0].recipientRead, true);
  // Simulate a long wait after pickup. The original challenge must still work.
  db.exec(
    "UPDATE deliveries SET created_at='2025-01-01T00:00:00.000Z',updated_at='2025-01-01T00:00:01.000Z'",
  );
  scheduler.sweep();
  assert.equal(store.listMessages(roomId)[0].deliveries?.[0].review, 'waiting');
  const budget = store.getRoom(roomId)!.budgetRemaining;
  await app.close();
  db.close();
  // An offline MCP call has no durable outbox. Reopen the database with a new
  // service and verify that a later explicit reply can use the original challenge.
  const offline = await child('packages/server/src/cli.ts', 'mcp', {
    id: 2,
    jsonrpc: '2.0',
    method: 'tools/call',
    params: { name: 'room_reply', arguments: { ...args, challenge: read.challenge, text: 'offline' } },
  });
  assert.match(JSON.parse(offline).error.message, /未自动重试/);
  ({ store, scheduler, app, db } = harness(file));
  ({ url } = await app.listen());
  scheduler.reconcileOnStartup();
  await scheduler.pollNativeReplies();
  assert.equal(store.getRoom(roomId)!.budgetRemaining, budget);
  assert.equal(store.listMessages(roomId).length, 1);
  assert.equal(store.listMessages(roomId)[0].deliveries?.[0].recipientRead, true);
  assert.equal(store.getDelivery(claim.deliveryId)?.state, 'accepted');
  assert.equal(store.getDelivery(claim.deliveryId)?.attemptCount, 2);
  assert.equal(store.claimSidecar(), null);
  assert.match(read.fileInstruction, /filePaths/);
  assert.doesNotMatch(read.fileInstruction, /专属目录|agent-chat-drops|沿用原文件|按要求在当前项目|另存/);
  assert.equal(fs.existsSync(path.join(folder, '.agent-chat-drops')), false);
  fs.writeFileSync(filePath, 'first');
  const hook = await child('plugins/antigravity-agent-chat/hooks/correlate-hook.mjs', 'pre-tool', {
    conversationId: claim.conversationId,
    toolCall: { name: 'write_file', args: { Path: JSON.stringify(filePath), Overwrite: true } },
  });
  assert.deepEqual(JSON.parse(hook), {});
  fs.writeFileSync(filePath, 'bridge-receipt');
  fs.writeFileSync(path.join(folder, 'unregistered.txt'), 'not a tool output');
  assert.ok(read.challenge, read.error);
  assert.match(read.completion, /room_reply/);
  assert.equal(read.bindingId, claim.bindingId);
  assert.equal(read.nativeSessionId, claim.conversationId);
  assert.equal((await retry(2)).status, 409);
  assert.equal((await call('room_read', {}, false)).ok, false);
  assert.equal((await call('room_reply', { challenge: 'wrong', text: 'no' })).ok, false);
  const answer = { challenge: read.challenge, text: 'yes', filePaths: [filePath, 'receipt.txt'] };
  assert.equal((await call('room_reply', answer)).ok, true);
  const reply = store.listMessages(roomId).find((m) => m.sourceDeliveryId === claim.deliveryId);
  assert.equal(reply?.attachments?.length, 1);
  assert.equal(reply?.attachments?.[0].name.toLowerCase(), 'receipt.txt');
  assert.equal(reply?.attachments?.[0].path, filePath);
  assert.equal((await call('room_reply', answer)).ok, false);
  await scheduler.drain();
  const second = store.claimSidecar()!;
  assert.notEqual(second.conversationId, claim.conversationId);
  store.updateMember(roomId, ids[1], { allowNativeOutput: false });
  store.updateMember(roomId, ids[1], { allowNativeOutput: true });
  assert.equal(store.getDelivery(second.deliveryId)?.state, 'cancelled');
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='native_folders'").get(), undefined);
  fs.writeFileSync(path.join(folder, 'late.txt'), 'normal project permissions');
  assert.equal(store.publishDeliveryReply(second.deliveryId, 'late').ok, false);
  assert.equal(store.getDelivery(claim.deliveryId)?.state, 'published');
  assert.equal(fs.existsSync(path.join(dir, 'must-not-exist')), false);
});

test('OpenCode settings keep password private, HTTP poll publishes once and clears pending state', async (t) => {
  const { app, db, adapters, store, scheduler } = harness();
  let id = '',
    historyReads = 0;
  const oc = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== 'Basic ' + Buffer.from('opencode:fixture').toString('base64')) {
      res.writeHead(401);
      res.end('{}');
      return;
    }
    if (req.url === '/api/info') return res.end('{"version":"fixture"}');
    if (req.url === '/api/session') return res.end('{"data":[{"id":"s","directory":""}]}');
    if (req.url === '/api/session/s/prompt') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      id = JSON.parse(raw).id;
      return res.end('{}');
    }
    if (req.url === '/api/session/s/inbox') return res.end('{"data":[]}');
    if (req.url?.startsWith('/api/session/s/message?')) {
      historyReads++;
      return res.end(
        JSON.stringify({
          data: [
            { type: 'idle', outcome: 'succeeded' },
            {
              type: 'assistant',
              finish: 'stop',
              time: { completed: 2 },
              content: [
                { type: 'reasoning', text: 'hidden' },
                { type: 'text', text: 'public answer' },
              ],
            },
            { type: 'user', id },
          ],
        }),
      );
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => oc.listen(0, '127.0.0.1', resolve));
  const { url } = await app.listen();
  t.after(async () => {
    oc.close();
    await app.close();
    db.close();
  });
  const addr = oc.address() as { port: number };
  const endpoint = 'http://127.0.0.1:' + addr.port;
  const headers = { Authorization: 'Bearer ' + app.bearerToken, 'Content-Type': 'application/json' };
  const access = await fetch(url + '/v1/opencode/access', {
    headers,
    method: 'PUT',
    body: JSON.stringify({ kind: 'password', value: 'fixture', endpoint }),
  });
  assert.deepEqual(await access.json(), { endpoint, configured: true });
  const [s] = await adapters.opencode.discover('E:/repo');
  assert.equal(s.projectPath, '');
  const binding = store.upsertBinding({
    ...s,
    product: 'opencode',
    origin: 'original',
    displayName: 'OC',
    isDemo: false,
  });
  const roomId = store.createRoom({ name: 'test', projectName: '', mode: 'live' }).id;
  store.addMembersBatch(roomId, [{ bindingId: binding.id }]);
  const member = store.listMembers(roomId, false).find((m) => m.bindingId)!;
  const m = scheduler.sendMessage({
    roomId,
    text: 'test',
    mode: 'mention',
    responderMemberIds: [member.memberId],
    confirmedPreview: true,
  });
  assert.ok(m.ok, m.error);
  await scheduler.drain();
  await scheduler.pollNativeReplies();
  await scheduler.pollNativeReplies();
  assert.equal(historyReads, 1);
  assert.deepEqual(
    store.listMessages(roomId).map((m) => m.text),
    ['test', 'public answer'],
  );
  const delta = await fetch(url + '/v1/rooms/' + roomId + '/messages?afterSeq=1&watch=' + m.message!.id, {
    headers,
  });
  assert.match(await delta.text(), /"state":"published"/);
  assert.deepEqual(await (await fetch(url + '/v1/opencode/access', { method: 'DELETE', headers })).json(), {
    endpoint,
    configured: false,
  });
});

test('Codex hook accepts only matching root PreToolUse, excludes lifecycle and child sessions', async (t) => {
  const { app, db, store } = harness();
  const { url } = await app.listen();
  t.after(async () => {
    await app.close();
    db.close();
  });
  const run = (mode: string, extra: object = {}) =>
    new Promise<void>((resolve, reject) => {
      const proc = execFile(
        process.execPath,
        ['plugins/codex-agent-chat/hooks/correlate-hook.mjs', mode],
        {
          windowsHide: true,
          timeout: 4000,
          env: { ...process.env, AGENT_CHAT_SERVER_URL: url, AGENT_CHAT_HOOK_TOKEN: app.hookToken },
        },
        (err, out) =>
          err ? reject(err) : out === '{}' ? resolve() : reject(Error('unexpected hook response')),
      );
      proc.stdin!.end(
        JSON.stringify({ session_id: 'thread-a', tool_name: 'mcp__agent_chat__room_members', ...extra }),
      );
    });
  await run('prompt');
  await run('stop');
  await run('pre-tool', { parent_session_id: 'another' });
  assert.equal(store.verifyHookEvidence('codex', 'thread-a', 'room_members'), false);
  await run('pre-tool');
  assert.ok(store.verifyHookEvidence('codex', 'thread-a', 'room_members'));
  assert.equal(store.verifyHookEvidence('codex', 'thread-a', 'room_reply'), false);
});

test('only the scoped Codex companion can claim a definite daemon failure once', async (t) => {
  const { store, db, app, scheduler, adapters } = harness();
  const { url } = await app.listen();
  t.after(async () => {
    await app.close();
    db.close();
  });
  const thread = '00000000-0000-0000-0000-000000000001';
  const binding = store.upsertBinding({
    product: 'codex',
    surface: 'codex-cli',
    nativeSessionId: thread,
    projectPath: 'E:/test',
    nativeTitle: 'fixture',
    displayName: 'cx',
    origin: 'original',
    onlineState: 'manual_collect',
    isDemo: false,
    capabilities: {
      discover: 'list',
      deliver: 'queue',
      wake: 'unverified',
      reply: 'explicit_mcp',
      stream: false,
      cancel: 'manual',
      idempotentSend: false,
      toolIsolation: 'host_policy',
    },
  });
  const roomId = store.createRoom({ name: 'test', projectName: '', mode: 'live' }).id;
  store.addMembersBatch(roomId, [{ bindingId: binding.id }]);
  const member = store.listMembers(roomId, false).find((m) => m.bindingId)!;
  // Old installations could retain an unawakened CLI receipt.
  adapters.codex.submit = async (input) => ({
    state: 'queued_not_woken',
    nativeRequestId: input.deliveryId,
    errorText: DAEMON_UNAVAILABLE,
  });
  const m = scheduler.sendMessage({
    roomId,
    text: 'test',
    mode: 'mention',
    responderMemberIds: [member.memberId],
    confirmedPreview: true,
  });
  await scheduler.drain();
  const deliveryId = m.deliveries![0].id;
  store.updateDeliveryState(deliveryId, {
    state: 'queued_not_woken',
    reasonCode: 'daemon_unavailable',
    errorText: '已排队等待原会话',
  });
  const claim = (target = thread) =>
    fetch(url + '/v1/internal/codex/claim-wake', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + app.bearerToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId, thread: target, deliveryId }),
    });
  assert.equal((await claim('wrong')).status, 409);
  assert.equal((await claim()).status, 200);
  assert.equal((await claim()).status, 409);
  assert.equal(store.publishDeliveryReply(deliveryId, 'done').ok, true);
  assert.equal(store.getDelivery(deliveryId)?.errorText, null);
});

test('sidecar crash after claim before ack never redispatches or charges twice', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  const file = path.join(dir, 'test.sqlite');
  const one = harness(file);
  const roomId = one.store.createRoom({ name: 'chain', projectName: '', mode: 'live', budgetTotal: 5 }).id;
  const bindings = ['native-a', 'native-b'].map((nativeSessionId) =>
    one.store.upsertBinding({
      product: 'antigravity',
      surface: 'test',
      nativeSessionId,
      projectPath: dir,
      nativeTitle: 'test',
      displayName: nativeSessionId,
      origin: 'original',
      onlineState: 'manual_collect',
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
    }),
  );
  one.store.addMembersBatch(
    roomId,
    bindings.map((b) => ({ bindingId: b.id })),
  );
  const ids = one.store
    .listMembers(roomId, false)
    .filter((m) => m.bindingId)
    .map((m) => m.memberId);
  const msg = one.scheduler.sendMessage({
    roomId,
    mode: 'debate',
    nativeOutput: true,
    text: 'test',
    responderMemberIds: ids,
    confirmedPreview: true,
  });
  assert.ok(msg.ok, msg.error);
  await one.scheduler.drain();
  const claim = one.store.claimSidecar()!;
  assert.ok(claim);
  const remaining = one.store.getRoom(roomId)!.budgetRemaining;
  one.db.close();
  const { db, scheduler, store } = harness(file);
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  scheduler.reconcileOnStartup();
  scheduler.reconcileOnStartup();
  await scheduler.drain();
  const delivery = store.getDelivery(claim.deliveryId)!;
  assert.equal(delivery.state, 'unknown_submit');
  assert.equal(delivery.attemptCount, 1);
  assert.equal(store.getRoom(roomId)!.budgetRemaining, remaining);
  assert.equal(store.claimSidecar(), null);
  assert.equal(store.acknowledgeSidecar(delivery.id, 'wrong', true, 0), false);
  assert.equal(store.acknowledgeSidecar(delivery.id, claim.receipt, true, 0), true);
  assert.equal(store.acknowledgeSidecar(delivery.id, claim.receipt, false, 1), false);
  scheduler.reconcileOnStartup();
  assert.equal(store.getDelivery(delivery.id)!.state, 'accepted');
  assert.equal(store.getRoom(roomId)!.budgetRemaining, remaining);
  assert.equal(store.claimSidecar(), null);
});

for (const product of ['kimi-code', 'deepseek-harness'] as const)
  test(product + ' reports real stream loss without replaying a partial answer', async () => {
    const adapter = new AcpAdapter({
      product,
      displayName: 'test',
      command: process.execPath,
      args: [path.resolve('tests/acp-fixture.mjs'), 'disconnect'],
    });
    const result = await adapter.submit({
      deliveryId: 'job',
      binding: { nativeSessionId: 'test', projectPath: process.cwd() },
      envelopeText: 'test',
    } as SubmitDeliveryInput);
    assert.equal(result.state, 'unknown_submit');
    assert.match(result.errorText ?? '', /回传连接已中断/);
    assert.equal(result.immediateReplyText, undefined);
  });

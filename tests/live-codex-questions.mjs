// Opt in with node tests/live-codex-questions.mjs --live [model] [codex.exe].
// Uses the current account and creates an independent project and two test chats.
// The second App Server acts as a desktop writer. It leaves the desktop UI alone.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { locateCodexBinary } from '../packages/server/src/adapters/codex.ts';
import { codexClient, CodexRun } from '../packages/server/src/adapters/codex-rpc.ts';
import { startCodexSession } from '../packages/server/src/adapters/codex-projects.ts';
import { CodexQuestions } from '../packages/server/src/adapters/codex-questions.ts';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// This is the only MCP tool the probe approves. It has no side effects.
if (process.argv[2] === '--mcp-stdio') {
  const send = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  let pending;
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, result } = JSON.parse(line);
    if (id == null) continue;
    if (method === 'initialize')
      send(id, {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'ask_probe', version: '1.0.0' },
      });
    else if (method === 'tools/list')
      send(id, {
        tools: [
          {
            name: 'choose',
            description: 'Ask the user to choose a one-time test code and return only that code.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      });
    else if (method === 'tools/call' && params.name === 'choose') {
      pending = id;
      console.log(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'verify',
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: 'One-time test code',
            requestedSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
          },
        }),
      );
    } else if (!method && id === 'verify' && pending != null) {
      send(pending, { content: [{ type: 'text', text: result?.content?.code ?? 'CANCELLED' }] });
      pending = null;
    } else if (method === 'resources/list') send(id, { resources: [] });
    else if (method === 'resources/templates/list') send(id, { resourceTemplates: [] });
    else
      console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } }));
  }
  process.exit();
}
assert.equal(process.argv[2], '--live');
const binary = await locateCodexBinary(process.argv[4]);
assert.ok(binary);
const client = codexClient(binary);

const root = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'ac-codex-asks-'));
const cwd = path.join(root, 'project');
mkdirSync(cwd);
const projectName = '原生提问验证 ' + path.basename(root);
const model = process.argv[3] || 'gpt-6-sol';
const effort = 'low';
let session;
try {
  await client.initialize();
  session = await startCodexSession(client, {
    title: '原生提问验证',
    projectName,
    folders: [cwd],
    model,
    effort,
  });
  console.log(root, session.nativeSessionId);
} finally {
  await client.close(700);
}
await wait(500);
async function verify(session, mode) {
  const code = 'V' + randomUUID().replaceAll('-', '').slice(0, 7);
  const prompt =
    mode === 'direct'
      ? '本次仅验证原生用户提问。请现在调用 request_user_input_async 工具发出一个自由文本问题「请输入本次测试码」，不提供选项。若只有 request_user_input 则使用它。等我在弹窗回答后，最终只输出收到的测试码原文。如果工具不可用只回 NO_TOOL。不要访问文件、网络、其他工具或会话。'
      : '本次仅验证原生用户提问。请现在调用 request_user_input_async 工具发出一个自由文本问题「请输入本次测试码」，不提供选项。若只有 request_user_input 则使用它。发出异步提问后，若尚未收到回答，请立刻用空白回复结束本轮，不要停留等待。收到弹窗回应的新消息后，仅输出该条消息含有的新测试码原文，不复用旧的测试码。如果工具不可用只回 NO_TOOL。不要访问文件、网络、其他工具或会话。';
  const events = [];
  const run = new CodexRun(90000);
  const result = await run.submit(binary, {
    binding: session,
    deliveryId: 'del_' + randomUUID().replaceAll('-', '').slice(0, 12),
    nativeOutput: true,
    roomId: 'fixture',
    isDemo: false,
    recipientDisplayName: '验证',
    authorDisplayName: '测试员',
    envelopeText: prompt,
    promptText: prompt,
    codexProject: mode === 'direct' ? session.codexProject : undefined,
    interaction: async (req, signal) => {
      events.push(req.kind);
      if (
        req.kind !== 'question' ||
        signal.aborted ||
        req.questions.length !== 1 ||
        !req.questions[0].question.includes('测试码') ||
        !req.questions[0].allowText
      )
        return;
      await wait(mode === 'direct' ? 2200 : 6000);
      return { answers: { [req.questions[0].id]: [code] } };
    },
    canSubmit: () => true,
    isRunning: () => true,
    recordCodexInput: () => {
      events.push('steer');
      return true;
    },
    continueCodex: () => {
      events.push('follow');
      return true;
    },
    externalInteraction: (state) => events.push('external-' + state),
    onRunning: (turn) => events.push('start-' + (turn ? 'known' : 'queued')),
  });
  console.log(mode, result.state, events);
  if (mode !== 'direct') assert.ok(events.includes('start-queued') && events.includes('follow'));
  return (
    result.state === 'candidate' && events.includes('question') && result.immediateReplyText?.trim() === code
  );
}

assert.ok(await verify(session, 'direct'));
const owner = codexClient(binary);
try {
  await owner.initialize();
  const result = await owner.call('thread/resume', {
    threadId: session.nativeSessionId,
    excludeTurns: true,
    sandbox: 'read-only',
    approvalPolicy: 'never',
    runtimeWorkspaceRoots: [cwd],
  });
  assert.equal(result.thread.id, session.nativeSessionId);
  console.log('owner', result.thread.status);
  assert.ok(await verify(session, 'desktop-owner'));
} finally {
  await owner.close(600);
}
const tag = 'ask_probe_' + randomUUID().slice(0, 8);
const file = fileURLToPath(import.meta.url);
const token = 'P' + randomUUID().slice(0, 7);
const events = [];
let threadId, turnId;
const createQuestions = (id) =>
  new CodexQuestions(
    id,
    () => turnId,
    async (req) => {
      const [q] = req.questions;
      console.log('MCP card', req.kind, q?.id, q?.header?.startsWith(tag));
      if (
        req.kind === 'approval' &&
        q.id === 'decision' &&
        q.header === tag + ' · choose' &&
        events.length === 0
      ) {
        events.push('approval');
        return { answers: { decision: ['仅本次允许'] } };
      }
      if (req.kind === 'question' && q.id === 'code' && req.description === tag + ' · One-time test code') {
        events.push('form');
        return { answers: { code: [token] } };
      }
    },
  );
let questions;
const probe = codexClient(binary, false, undefined, {
  handle: (msg) => questions?.handle(msg),
  observe: (msg) => questions?.observe(msg),
  close: () => questions?.close(),
});
try {
  await probe.initialize();
  const info = await probe.call('thread/start', {
    projectId: session.codexProject.projectId,
    cwd,
    runtimeWorkspaceRoots: [cwd],
    model,
    ephemeral: false,
    sandbox: 'read-only',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    config: {
      model_reasoning_effort: effort,
      mcp_servers: { [tag]: { command: process.execPath, args: [file, '--mcp-stdio'] } },
    },
  });
  threadId = info.thread.id;
  assert.equal(info.thread.projectId, session.codexProject.projectId);
  assert.equal(info.thread.cwd, cwd);
  questions = createQuestions(threadId);
  await probe.call('thread/name/set', { threadId, name: 'MCP 表单授权验证' });
  console.log('MCP thread', threadId);
  const prompt =
    '本次只验证本地测试工具。请只调用一次 MCP 服务 ' +
    tag +
    ' 的 choose 工具，参数为空，等待用户授权和回答。最终答案仅原样输出这个工具返回的测试码。如果没有该工具只回复 NO_TOOL。不要执行命令或访问文件、网络、其他工具及会话。';
  const started = await probe.call('turn/start', {
    threadId,
    clientUserMessageId: 'probe-' + randomUUID(),
    input: [{ type: 'text', text: prompt, text_elements: [] }],
  });
  turnId = started.turn.id;
  let completed = false;
  for (let i = 0; i < 90; i++) {
    await probe.waitForTurn(threadId, turnId);
    const turn = (
      await probe.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' })
    ).data[0];
    if (turn?.id !== turnId || turn?.status === 'inProgress') continue;
    const final = turn.items.findLast((t) => t.type === 'agentMessage' && t.phase === 'final_answer')?.text;
    assert.equal(turn.status, 'completed');
    assert.deepEqual(events, ['approval', 'form']);
    assert.equal(final?.trim(), token);
    completed = true;
    break;
  }
  assert.ok(completed, 'MCP native turn timed out');
  console.log('PASS direct, desktop writer, MCP permission and form');
} finally {
  await probe.close(400);
}

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { connectorChecks } from '../packages/server/src/adapters/registry.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { AcpAdapter } from '../packages/server/src/adapters/acp.ts';
import { AcpQuestions, prepareDshQuestions } from '../packages/server/src/adapters/acp-questions.ts';
import { openDiscovery } from '../packages/server/src/adapters/process.ts';
import type { SubmitDeliveryInput } from '../packages/server/src/adapters/types.ts';

const prompt = {
  sessionId: 'session',
  toolCall: {
    toolCallId: 'call-1',
    title: 'AskUserQuestion',
    content: [{ type: 'content', content: { type: 'text', text: 'Color?' } }],
  },
  options: [
    { optionId: 'q0_opt_0', kind: 'allow_once', name: 'Red' },
    { optionId: 'q0_opt_1', kind: 'allow_once', name: 'Blue' },
    { optionId: 'q0_skip', kind: 'reject_once', name: 'Skip' },
  ],
};
function setup(interaction: SubmitDeliveryInput['interaction']) {
  let allowed = true;
  const input = {
    binding: { nativeSessionId: 'session' },
    canAskOwner: true,
    canAskOwnerNow: () => allowed,
    interaction,
  } as SubmitDeliveryInput;
  const questions = new AcpQuestions(input, () => true);
  return {
    questions,
    revoke: () => {
      allowed = false;
    },
  };
}

test('Kimi asks instead of granting the first allow_once, but ordinary one-shot tools stay automatic', async () => {
  let calls = 0;
  const { questions } = setup(async (request) => {
    calls++;
    assert.equal(request.questions[0].question, 'Color?');
    assert.equal(request.questions[0].header, 'Pick');
    assert.equal(request.questions[0].options?.[1].description, 'sky');
    assert.deepEqual(
      request.questions[0].options?.map((o) => o.label),
      ['Red', 'Blue'],
    );
    return { answers: { choice: ['Blue'] } };
  });
  questions.update('call-1', 'in_progress', {
    questions: [
      {
        question: 'Color?',
        header: 'Pick',
        options: [{ label: 'Blue', description: 'sky' }, { label: 'Hidden' }],
      },
    ],
  });
  assert.equal(await questions.permission(prompt), 'q0_opt_1');
  assert.equal(await questions.permission({ ...prompt, sessionId: 'foreign' }), undefined);
  assert.equal(await questions.permission({ ...prompt, _meta: { background: true } }), undefined);
  assert.equal(
    await questions.permission({
      ...prompt,
      toolCall: { toolCallId: 'edit' },
      options: [
        { optionId: 'always', kind: 'allow_always' },
        { optionId: 'once', kind: 'allow_once' },
      ],
    }),
    'once',
  );
  assert.equal(calls, 1);
  assert.equal(await setup(async () => ({ skip: true })).questions.permission(prompt), 'q0_skip');
  assert.equal(await setup(undefined).questions.permission(prompt), undefined);
});

test('DSH maps an explicit skip to an empty selection without granting access', async () => {
  const { questions } = setup(async () => ({ skip: true }));
  const request = {
    kind: 'agent-chat-question',
    id: 'q',
    sessionId: 'session',
    questions: [{ id: 'color', question: 'Color?' }],
  };
  const replies: unknown[] = [];
  await questions.ipc(request, (reply) => replies.push(reply));
  assert.deepEqual(replies, [
    { kind: 'agent-chat-answer', id: 'q', answers: [{ id: 'color', selected: [], custom: undefined }] },
  ]);
});

test('Kimi plan rejection and cancellation never implicitly select approval', async () => {
  const plan = {
    ...prompt,
    toolCall: { ...prompt.toolCall, title: 'ExitPlanMode' },
    options: [
      { optionId: 'plan_opt_0', kind: 'allow_once', name: 'Approve' },
      { optionId: 'plan_reject_and_exit', kind: 'reject_once', name: 'Reject' },
    ],
  };
  const { questions, revoke } = setup(async () => ({ answers: { choice: ['Reject'] } }));
  assert.equal(await questions.permission(plan), 'plan_reject_and_exit');
  const pending = questions.permission(plan);
  revoke();
  assert.equal(await pending, undefined);
  assert.equal(await questions.permission(plan), undefined);
  const cancelled = setup(
    async (_, signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ answers: { choice: ['Approve'] } }), { once: true });
      }),
  ).questions;
  const stale = cancelled.permission(plan);
  cancelled.cancel();
  assert.equal(await stale, undefined);
});

test('only explicit Kimi plan rejection completes a silent ACP turn without review', async () => {
  const adapter = new AcpAdapter({
    product: 'kimi-code',
    displayName: 'test',
    command: process.execPath,
    args: [path.resolve('tests/acp-fixture.mjs'), 'plan'],
  });
  for (const label of ['Reject and Exit', 'Approve']) {
    const result = await adapter.submit({
      deliveryId: 'job',
      roomId: 'test-room',
      binding: { nativeSessionId: 'test', projectPath: process.cwd() } as SubmitDeliveryInput['binding'],
      envelopeText: 'test',
      promptText: 'test',
      authorDisplayName: 'Owner',
      recipientDisplayName: 'Kimi',
      isDemo: false,
      canAskOwner: true,
      canAskOwnerNow: () => true,
      interaction: async () => ({ answers: { choice: [label] } }),
    });
    if (label === 'Approve') assert.equal(result.state, 'ambiguous');
    else
      assert.deepEqual(result, {
        state: 'cancelled',
        reasonCode: 'passed',
        errorText: '已拒绝计划，本轮未执行',
      });
  }
});

test('DSH transient Cordis answerer round-trips multiple selections and free text on a dedicated pipe', async () => {
  assert.equal(await prepareDshQuestions(process.execPath), undefined);
  const { questions } = setup(async (request) => {
    assert.equal(request.questions[0].multiple, true);
    assert.equal(request.questions[1].question, 'Notes?');
    return { answers: { colors: ['Red', 'Blue'], notes: ['green'] } };
  });
  const plugin = new URL('../packages/server/src/adapters/acp-dsh-questions.mjs', import.meta.url);
  const script = [
    'import {apply} from ' + JSON.stringify(plugin.href) + ';',
    'let ask,dispose;',
    'apply({on(event,fn){if(event==="user-questions/request")ask=fn;},effect(init){dispose=init();}});',
    'const result=await ask({agent:{session:{id:"session"}},questions:[',
    '{id:"colors",question:"Colors?",multiSelect:true,options:[{label:"Red"},{label:"Blue"}]},',
    '{id:"notes",question:"Notes?"}]});',
    'console.log(JSON.stringify({id:1,result}));dispose();',
  ].join('\n');
  const child = openDiscovery(process.execPath, ['--input-type=module', '-e', script], {
    ipc: (message, reply) => void questions.ipc(message, reply),
  });
  try {
    const result = await child.wait(1);
    assert.deepEqual(result?.result, {
      answers: [
        { id: 'colors', selected: ['Red', 'Blue'] },
        { id: 'notes', selected: [], custom: 'green' },
      ],
    });
  } finally {
    await child.close();
  }
});

test('DSH foreign sessions and cancelled questions cannot consume an owner response', async () => {
  let calls = 0;
  const { questions } = setup(
    async (_, signal) =>
      new Promise((resolve) => {
        calls++;
        signal.addEventListener('abort', () => resolve({ answers: { color: ['blue'] } }), { once: true });
      }),
  );
  const m = {
    kind: 'agent-chat-question',
    id: 'a',
    sessionId: 'session',
    questions: [{ id: 'color', question: 'Color?' }],
  };
  const replies: unknown[] = [];
  const reply = (data: unknown) => replies.push(data);
  await questions.ipc({ ...m, sessionId: 'foreign' }, reply);
  const pending = questions.ipc(m, reply);
  await questions.ipc({ ...m, kind: 'agent-chat-cancel' }, reply);
  await pending;
  assert.equal(calls, 1);
  assert.deepEqual(replies, Array(2).fill({ kind: 'agent-chat-answer', id: 'a' }));
});

test('DSH reports unverified versions and missing tools without enabling the overlay', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  mkdirSync(path.join(pkg, 'lib'), { recursive: true });
  const binaryPath = path.join(pkg, 'lib', 'bin.js');
  const check = async (version: string) => {
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }));
    return connectorChecks(
      'deepseek-harness',
      {
        version,
        binaryPath,
        detectedStatus: 'found',
        capabilities: {} as import('@agent-chat/shared').CapabilityDeclaration,
      },
      true,
    );
  };
  assert.match((await check('0.4.0-rc.2')).questions, /降级.*未验证/);
  assert.equal(await prepareDshQuestions(binaryPath), undefined);
  assert.match((await check('0.4.0-rc.1')).questions, /降级.*依赖/);
  const tool = path.join(pkg, '..', 'dsh-tool-ask-user');
  mkdirSync(tool);
  writeFileSync(path.join(tool, 'index.js'), '');
  assert.equal((await check('0.4.0-rc.1')).questions, '插件就绪');
  const overlay = await prepareDshQuestions(binaryPath);
  assert.ok(overlay);
  await overlay.cleanup();
});

test('connector checks distinguish host service, binary and version coverage', async () => {
  const check = (
    product: 'antigravity' | 'opencode' | 'codex' | 'kimi-code',
    version: string,
    enabled = true,
  ) =>
    connectorChecks(
      product,
      {
        detectedStatus: 'found',
        version,
        binaryPath: null,
        capabilities: { discover: 'pair' } as import('@agent-chat/shared').CapabilityDeclaration,
      },
      enabled,
    );
  assert.match((await check('antigravity', 'App (agentapi)')).questions, /降级/);
  assert.match((await check('codex', 'codex-cli 0.999.0')).questions, /版本变化/);
  assert.equal((await check('opencode', '2.5.1')).messaging, '服务已连接');
  assert.equal((await check('kimi-code', '2.11.1')).projects, '单目录会话');
  assert.equal((await check('codex', '', false)).questions, '已停用');
});

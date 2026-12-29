import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CodexQuestions } from '../packages/server/src/adapters/codex-questions.ts';
import type { InteractionRequest, InteractionAnswer } from '@agent-chat/shared';

const turnId = 'turn',
  threadId = 'thread',
  serverName = 'local';
const method = 'mcpServer/elicitation/request';
const base = {
  threadId,
  turnId,
  serverName,
  mode: 'form',
  message: 'Export options',
  requestedSchema: { type: 'object', properties: {}, required: [] },
};
const cancel = { action: 'cancel', content: null };

test('Codex forwards typed MCP answers, mapping labels to native keys and leaving out optional fields', async () => {
  const requests: InteractionRequest[] = [];
  const codex = new CodexQuestions(
    threadId,
    () => turnId,
    async (req): Promise<InteractionAnswer> => {
      requests.push(req);
      if (req.kind === 'approval') return { answers: { decision: ['仅本次允许'] } };
      return {
        answers: { format: ['Web'], targets: ['Mobile', 'Desktop'], zip: ['否'], count: ['3'], note: [] },
      };
    },
  );
  const msg = {
    id: 1,
    method,
    params: {
      ...base,
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'export', tool_params: { file: 'output' } },
    },
  };
  assert.deepEqual(await codex.handle(msg), { action: 'accept', content: {} });
  assert.match(requests[0].questions[0].question, /output/);
  assert.deepEqual(
    requests[0].questions[0].options?.map((o) => o.label),
    ['仅本次允许', '拒绝'],
  );
  const requestedSchema = {
    type: 'object',
    properties: {
      format: { type: 'string', oneOf: [{ const: 'html', title: 'Web' }] },
      targets: {
        type: 'array',
        items: {
          anyOf: [
            { const: 'm', title: 'Mobile' },
            { const: 'd', title: 'Desktop' },
          ],
        },
        minItems: 1,
      },
      zip: { type: 'boolean' },
      count: { type: 'integer', minimum: 1, maximum: 4 },
      note: { type: 'string' },
    },
    required: ['format', 'targets', 'zip', 'count'],
  };
  assert.deepEqual(await codex.handle({ id: 2, method, params: { ...base, requestedSchema } }), {
    action: 'accept',
    content: { format: 'html', targets: ['m', 'd'], zip: false, count: 3 },
  });
  assert.equal(requests[1].questions[1].multiple, true);
  assert.equal(requests[1].questions[3].max, 4);
  assert.equal(requests[1].questions[4].optional, true);
});

test('Codex only associates turn-less MCP requests with the active named tool and withdraws resolved URLs', async () => {
  const requests: InteractionRequest[] = [];
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  const codex = new CodexQuestions(
    threadId,
    () => turnId,
    async (req, signal) => {
      requests.push(req);
      if (req.questions[0].id === 'browser') {
        resolve();
        await new Promise<void>((done) => signal.addEventListener('abort', () => done(), { once: true }));
        return undefined;
      }
      return { answers: { confirm: ['拒绝'] } };
    },
  );
  const params = { ...base, turnId: null };
  assert.equal(await codex.handle({ id: 1, method, params }), undefined);
  const item = { type: 'mcpToolCall', server: serverName, id: 'tool1' };
  codex.observe({ method: 'item/started', params: { threadId, turnId, item } });
  assert.equal(
    await codex.handle({ id: 2, method, params: { ...params, serverName: 'foreign' } }),
    undefined,
  );
  assert.equal(await codex.handle({ id: 3, method, params: { ...params, turnId: 'other' } }), undefined);
  assert.deepEqual(await codex.handle({ id: 4, method, params }), { action: 'decline', content: null });
  codex.observe({ method: 'item/completed', params: { threadId, turnId, item } });
  assert.equal(await codex.handle({ id: 5, method, params }), undefined);
  const link = {
    id: 6,
    method,
    params: { ...base, mode: 'url', url: 'https://example.test/confirm?code=private' },
  };
  const browser = codex.handle(link);
  await promise;
  assert.equal(await codex.handle(link), undefined);
  assert.doesNotMatch(JSON.stringify(requests), /private/);
  codex.observe({ method: 'serverRequest/resolved', params: { threadId, requestId: 6 } });
  assert.deepEqual(await browser, { action: 'decline', content: null });
  assert.deepEqual(
    await codex.handle({
      id: 7,
      method,
      params: { ...base, requestedSchema: { type: 'object', properties: { x: { type: 'object' } } } },
    }),
    cancel,
  );
  assert.equal(requests.length, 2);
});

test('legacy approvals cannot be answered by a different conversation or after an item completes', async () => {
  let count = 0;
  const codex = new CodexQuestions(
    threadId,
    () => turnId,
    async () => {
      count++;
      return { answers: { decision: ['拒绝'] } };
    },
  );
  const item = { type: 'commandExecution', id: 'tool' };
  const msg = {
    id: 8,
    method: 'execCommandApproval',
    params: { conversationId: threadId, callId: item.id, command: ['echo', 'test'] },
  };
  assert.equal(await codex.handle(msg), undefined);
  codex.observe({ method: 'item/started', params: { threadId, turnId, item } });
  assert.equal(
    await codex.handle({ ...msg, params: { ...msg.params, conversationId: 'elsewhere' } }),
    undefined,
  );
  assert.deepEqual(await codex.handle(msg), { decision: 'abort' });
  codex.observe({ method: 'item/completed', params: { threadId, turnId, item } });
  assert.equal(await codex.handle(msg), undefined);
  assert.equal(count, 1);
});

import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const mode = process.argv[2];
const send = (msg) => console.log(JSON.stringify({ jsonrpc: '2.0', ...msg }));
const alpha = '["a","alpha"]',
  beta = '["b","beta"]';
let model = mode === 'create-unconfigured' ? '' : alpha,
  effort = '';
function configOptions() {
  const levels = model === alpha ? ['', 'low'] : ['medium', 'high'];
  return [
    {
      type: 'select',
      category: 'model',
      id: 'model',
      currentValue: model,
      options: [
        { group: 'a', name: 'Provider A', options: [{ value: alpha, name: 'Alpha' }] },
        { group: 'b', name: 'Provider B', options: [{ value: beta, name: 'Beta' }] },
      ],
    },
    {
      type: 'select',
      category: 'thought_level',
      id: 'reasoning_effort',
      currentValue: effort,
      options: levels.map((value) => ({ value, name: value || 'Provider default' })),
    },
  ];
}
function chunk(text, sessionId = 'test', extra = {}) {
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
        ...extra,
      },
    },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (process.argv[3]) appendFileSync(process.argv[3], line + '\n');
  if (mode.startsWith('create')) {
    if (method === 'session/list')
      send({ id, result: { sessions: [{ sessionId: 'test', cwd: params.cwd }] } });
    if (method === 'initialize')
      send({
        id,
        result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } },
      });
    if (method === 'session/new' || method === 'session/resume') {
      const sessionId = method === 'session/new' ? 'test' : mode === 'create-wrong-id' ? 'other' : undefined;
      send({ id, result: { sessionId, configOptions: configOptions() } });
    }
    if (method === 'session/set_config_option') {
      if (mode !== 'create-ignore') {
        if (params.configId === 'model') {
          model = params.value;
          effort = model === beta ? 'medium' : '';
        }
        if (params.configId === 'reasoning_effort') effort = params.value;
      }
      send({ id, result: { configOptions: configOptions() } });
    }
    if (method === 'session/close')
      send(mode === 'create-close-error' ? { id, error: { code: -32000 } } : { id, result: {} });
    continue;
  }
  if (method === 'initialize')
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities:
          mode === 'unsupported'
            ? {}
            : mode === 'load'
              ? { loadSession: true }
              : { sessionCapabilities: { resume: {} } },
      },
    });
  if (method === 'session/list') send({ id, result: { sessions: [{ sessionId: 'test', cwd: params.cwd }] } });
  if (method === 'session/new') send({ id, result: { sessionId: 'test' } });
  if (method === 'session/load' || method === 'session/resume') {
    chunk('replay');
    if ((mode === 'load') !== (method === 'session/load')) send({ id, error: {} });
    else send({ id, result: {} });
    chunk('before prompt');
  }
  if (method === 'session/prompt') {
    if (mode === 'disconnect') {
      chunk('unfinished');
      process.stdout.write('', () => process.exit(0));
      continue;
    }
    if (['subscription', 'partial', 'no-model', 'unknown'].includes(mode)) {
      if (mode === 'partial') chunk('partial');
      send({
        id,
        error:
          mode === 'no-model'
            ? { code: -32603, data: { details: 'Model not set' } }
            : {
                code: mode === 'unknown' ? -32603 : -32000,
                message: 'Your current subscription does not have access to Kimi Code. PRIVATE',
              },
      });
      continue;
    }
    if (mode === 'cancel') continue;
    if (mode === 'plan') {
      send({
        id,
        method: 'session/request_permission',
        params: {
          sessionId: 'test',
          toolCall: { title: 'ExitPlanMode', toolCallId: 'plan' },
          options: [
            { optionId: 'plan_opt_0', kind: 'allow_once', name: 'Approve' },
            { optionId: 'plan_reject_and_exit', kind: 'reject_once', name: 'Reject and Exit' },
          ],
        },
      });
      continue;
    }
    if (['approve', 'edit', 'execute', 'foreign'].includes(mode)) {
      send({
        id,
        method: 'session/request_permission',
        params: {
          sessionId: mode === 'foreign' ? 'other' : 'test',
          toolCall: {
            title: 'test tool',
            toolCallId: 'tool-1',
            kind: mode,
            ...(mode === 'edit'
              ? { content: [{ type: 'diff', path: 'file.js', newText: 'x'.repeat(20000) }] }
              : { rawInput: { path: 'file.js' } }),
          },
          options: [
            { kind: 'allow_always', optionId: 'forever' },
            { kind: 'allow_once', optionId: 'once' },
          ],
        },
      });
      continue;
    }
    send({ id, method: 'session/request_permission', params: {} });
  }
  if (result?.outcome?.outcome === 'selected') {
    if (mode !== 'plan') chunk(result.outcome.optionId);
    send({ id: 3, result: { stopReason: 'end_turn' } });
  }
  if (result?.outcome?.outcome === 'cancelled') {
    chunk('foreign', 'other');
    chunk('thinking', 'test', { sessionUpdate: 'agent_thought_chunk' });
    chunk('background', 'test', { _meta: { background: true } });
    chunk('回答', 'test', { messageId: 'a' });
    chunk('完成', 'test', { messageId: mode === 'mixed' ? 'b' : 'a' });
    send({ id: 3, result: { stopReason: 'end_turn' } });
    chunk('late');
  }
  if (method === 'session/cancel') send({ id: 3, result: { stopReason: 'cancelled' } });
}

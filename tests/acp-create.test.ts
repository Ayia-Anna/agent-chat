import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { AcpAdapter } from '../packages/server/src/adapters/acp.ts';

const alpha = '["a","alpha"]', beta = '["b","beta"]';

function fixture(t: TestContext, mode = 'create') {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'acp-create-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const trace = path.join(cwd, 'trace.jsonl');
  const adapter = new AcpAdapter({
    product: 'deepseek-harness', displayName: 'DSH', command: process.execPath,
    args: [path.resolve('tests/acp-fixture.mjs'), mode, trace],
  });
  const created: string[] = [];
  const input = { cwd, title: '新成员', onCreated: (id: string) => { created.push(id); } };
  const calls = () => readFileSync(trace, 'utf-8').trim().split('\n')
    .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> });
  const methods = () => calls().map(row => row.method);
  return { adapter, input, created, calls, methods };
}

test('ACP new returns opaque model choices, only active efforts, and records the ID before closing', async t => {
  const { adapter, input, created, calls, methods } = fixture(t);
  assert.equal(await adapter.canCreate(), true);
  assert.equal(await adapter.canCreate(input.cwd), false);
  assert.equal(await adapter.canCreate(path.join(input.cwd, 'missing.exe')), false);
  const result = await adapter.prepareSession({
    ...input,
    onCreated(id) {
      assert.deepEqual(methods(), ['initialize', 'session/new']);
      input.onCreated(id);
    },
  });
  assert.deepEqual(created, ['test']);
  assert.equal(result.session.nativeSessionId, 'test');
  assert.equal(result.session.nativeTitle, input.title);
  assert.equal(result.session.projectPath, input.cwd);
  assert.equal(result.session.model, 'Provider A / Alpha');
  assert.equal(result.session.effort, undefined);
  assert.equal(result.model, alpha);
  assert.deepEqual(result.options.map(o => [o.id, o.label, o.efforts]), [
    [alpha, 'Provider A / Alpha', ['low']], [beta, 'Provider B / Beta', []],
  ]);
  assert.deepEqual(methods(), ['initialize', 'session/new', 'session/close']);
  assert.deepEqual(calls()[1].params, { cwd: input.cwd, mcpServers: [] });
  assert.deepEqual(calls()[2].params, { sessionId: 'test' });
});

test('ACP resumes the same ID, refreshes efforts after model change and confirms each write', async t => {
  const { adapter, input, created, calls, methods } = fixture(t);
  const result = await adapter.prepareSession({ ...input, nativeSessionId: 'test', model: beta, effort: 'high' });
  assert.deepEqual(created, []);
  assert.equal(result.model, beta);
  assert.equal(result.session.model, 'Provider B / Beta');
  assert.equal(result.session.effort, 'high');
  assert.deepEqual(result.options.map(o => o.efforts), [[], ['medium', 'high']]);
  assert.deepEqual(methods(), ['initialize', 'session/resume', 'session/set_config_option',
    'session/set_config_option', 'session/close']);
  assert.deepEqual(calls().slice(1, 4).map(c => c.params), [
    { sessionId: 'test', cwd: input.cwd, mcpServers: [] },
    { sessionId: 'test', configId: 'model', value: beta },
    { sessionId: 'test', configId: 'reasoning_effort', value: 'high' },
  ]);
});

test('ACP ignores replay during load and only permits defaults without config options', async t => {
  const { adapter, input, methods } = fixture(t, 'load');
  const current = { ...input, nativeSessionId: 'test' };
  assert.deepEqual((await adapter.prepareSession(current)).options, []);
  await assert.rejects(adapter.prepareSession({ ...current, model: beta }), /不支持/);
  assert.deepEqual(methods(), ['initialize', 'session/load', 'initialize', 'session/load']);
});

test('ACP refuses stale configuration, unavailable resume, switched identities and unconfirmed changes', async t => {
  for (const [mode, expected] of [
    ['create', /不支持所选/], ['unsupported', /不支持恢复/],
    ['create-ignore', /回读不符/], ['create-wrong-id', /ID 不符/],
    ['create-close-error', /session\/close/],
  ] as const) {
    const { adapter, input, methods, created } = fixture(t, mode);
    const config = mode === 'unsupported' ? {} : {
      nativeSessionId: 'test', model: beta, effort: mode === 'create' ? 'low' : 'high',
    };
    await assert.rejects(adapter.prepareSession({ ...input, ...config }), expected);
    assert.deepEqual(created, []);
    assert.ok(!methods().includes('session/new') && !methods().includes('session/prompt'));
    if (mode === 'create' || mode === 'create-ignore') assert.equal(methods().at(-1), 'session/close');
  }
});

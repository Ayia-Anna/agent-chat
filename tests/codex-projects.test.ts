import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkCodexProject,
  codexAccountKey,
  startCodexSession,
} from '../packages/server/src/adapters/codex-projects.ts';

const input = {
  projectName: '协作项目',
  folders: ['E:/Work/文档', 'D:/Sources/App'],
  title: '检查改动',
  model: 'test-model',
  effort: 'high',
};
const reversed = ['d:\\sources\\APP\\', 'e:/WORK/文档/'];
const identity = {
  account: { type: 'chatgpt', email: 'mock@example.invalid' },
  userId: 'user',
  workspaceRouting: { chatgptAccountId: 'workspace' },
};
const project = (id: string, paths = input.folders, name = input.projectName) => ({
  id,
  name,
  roots: paths.map((path) => ({ path })),
});

type Args = Record<string, unknown>;
function started(params: Args, id: string) {
  return {
    thread: { id, projectId: params.projectId, cwd: params.cwd },
    model: params.model,
    reasoningEffort: (params.config as Args).model_reasoning_effort,
    runtimeWorkspaceRoots: params.runtimeWorkspaceRoots,
  };
}

// Only the App Server methods required to create an empty thread are available.
function fixture(overrides: Record<string, (args: Args) => unknown> = {}) {
  const calls: { method: string; params: Args }[] = [];
  const threads = new Map<unknown, Args>();
  const handlers: Record<string, (args: Args) => unknown> = {
    'account/read': () => identity,
    'config/read': () => ({
      config: { projects: Object.fromEntries(input.folders.map((dir) => [dir, { trust_level: 'trusted' }])) },
    }),
    'project/list': () => ({ data: [project('existing')] }),
    'project/create': (p) => ({ project: { id: 'new', roots: p.roots } }),
    'thread/start': (p) => {
      const result = started(p, 'thread-' + (threads.size + 1));
      threads.set(result.thread.id, result.thread);
      return result;
    },
    'thread/name/set': (p) => {
      threads.get(p.threadId)!.name = p.name;
      return {};
    },
    'thread/read': (p) => ({ thread: threads.get(p.threadId) }),
    ...overrides,
  };
  return {
    sent: (method: string) => calls.filter((c) => c.method === method).map((c) => c.params),
    methods: () => calls.map((c) => c.method),
    async call<T>(method: string, params: Args): Promise<T> {
      calls.push({ method, params });
      assert.ok(handlers[method], 'Unexpected RPC: ' + method);
      return (await handlers[method](params)) as T;
    },
  };
}

test('Codex account receipts distinguish users and workspaces without storing identity fields', async () => {
  const key = (data: object) => codexAccountKey(fixture({ 'account/read': () => data }));
  const original = await key(identity);
  assert.match(original, /^[a-f0-9]{64}$/);
  assert.equal(await key({ ...identity, account: { type: 'chatgpt' } }), original);
  assert.notEqual(await key({ ...identity, userId: 'other' }), original);
  assert.notEqual(await key({ ...identity, workspaceRouting: { chatgptAccountId: 'other' } }), original);
  const fallback = { ...identity.account, workspaceName: 'one' };
  assert.notEqual(
    await key({ account: fallback }),
    await key({ account: { ...fallback, workspaceName: 'two' } }),
  );
  await assert.rejects(key({ account: { type: 'chatgpt' } }), /账号/);
  await assert.rejects(key({ account: { type: 'apiKey' } }), /账号/);
  const loggedOut = fixture({ 'account/read': () => ({ account: null }) });
  await assert.rejects(startCodexSession(loggedOut, input), /登录/);
  assert.deepEqual(loggedOut.methods(), ['account/read']);
});

test('Codex default workspace bypasses project discovery, creation and verification', async () => {
  const client = fixture();
  const defaults = { projectName: '默认项目', folders: [], title: input.title };
  const cwd = 'E:/Internal';
  const session = await startCodexSession(client, { ...defaults, defaultDirectory: cwd });
  assert.equal(session.codexProject.projectId, null);
  assert.deepEqual(session.codexProject.roots, [cwd]);
  assert.equal(session.projectPath, cwd);
  assert.equal(await checkCodexProject(client, session.codexProject), true);
  assert.deepEqual(client.methods(), ['account/read', 'thread/start', 'thread/name/set', 'thread/read']);
  assert.equal(client.sent('thread/start')[0].projectId, null);
  assert.deepEqual(client.sent('thread/start')[0].runtimeWorkspaceRoots, [cwd]);
  await assert.rejects(startCodexSession(client, defaults), /工作目录/);
  assert.equal(client.sent('thread/start').length, 1);
});

test('Codex follows all cursors and matches only the full folder set regardless of Windows case, order and title', async () => {
  const client = fixture({
    'project/list': ({ cursor }) => {
      if (!cursor) return { data: [project('subset', [input.folders[0]])], nextCursor: 'two' };
      if (cursor === 'two')
        return { data: [project('superset', [...input.folders, 'E:/More'])], nextCursor: 'three' };
      return { data: [project('exact', reversed, '另一个名称')] };
    },
  });
  const session = await startCodexSession(client, input);
  assert.deepEqual(
    client.sent('project/list').map((p) => p.cursor),
    [undefined, 'two', 'three'],
  );
  assert.equal(client.sent('project/create').length, 0);
  assert.equal(session.codexProject.projectId, 'exact');
  assert.deepEqual(session.codexProject.roots, input.folders);
  assert.equal(session.codexProject.accountKey, await codexAccountKey(fixture()));
  assert.equal(session.nativeTitle, input.title);
  assert.equal(session.model, input.model);
  assert.equal(session.effort, input.effort);
  assert.deepEqual(client.sent('thread/start'), [
    {
      projectId: 'exact',
      cwd: input.folders[0],
      runtimeWorkspaceRoots: input.folders,
      sandbox: 'workspace-write',
      model: input.model,
      ephemeral: false,
      config: { model_reasoning_effort: input.effort },
    },
  ]);
});

test('Concurrent Codex invitations create one project for a missing set and distinct threads with their chosen cwd', async () => {
  const client = fixture({
    'project/list': ({ cursor }) =>
      cursor ? { data: [] } : { data: [project('same-name', [input.folders[0]])], nextCursor: 'end' },
  });
  const [one, two] = await Promise.all([
    startCodexSession(client, input),
    startCodexSession(client, { ...input, folders: reversed, title: '另一位成员' }),
  ]);
  assert.deepEqual(
    client.sent('project/list').map((p) => p.cursor),
    [undefined, 'end'],
  );
  const created = client.sent('project/create');
  assert.equal(created.length, 1);
  assert.equal(created[0].name, input.projectName);
  assert.deepEqual(created[0].roots, project('new').roots);
  assert.match(String(created[0].idempotencyKey), /^[a-f0-9-]{36}$/);
  assert.deepEqual(
    client.sent('thread/start').map((p) => p.projectId),
    ['new', 'new'],
  );
  assert.notEqual(one.nativeSessionId, two.nativeSessionId);
  assert.equal(one.projectPath, input.folders[0]);
  assert.equal(two.projectPath, reversed[0]);
});

test('Codex concurrent lookups never share a project between different accounts', async () => {
  const other = fixture({
    'account/read': () => ({ ...identity, userId: 'other' }),
    'project/list': () => ({ data: [project('other-account')] }),
  });
  const [a, b] = await Promise.all([startCodexSession(fixture(), input), startCodexSession(other, input)]);
  assert.equal(a.codexProject.projectId, 'existing');
  assert.equal(b.codexProject.projectId, 'other-account');
});

test('Codex stops before creating a thread on repeated cursors or a mismatched project/create receipt', async () => {
  const loop = fixture({ 'project/list': () => ({ data: [], nextCursor: 'same' }) });
  await assert.rejects(startCodexSession(loop, input), /分页/);
  assert.deepEqual(loop.methods(), ['account/read', 'project/list', 'project/list']);
  const wrong = fixture({
    'project/list': () => ({ data: [] }),
    'project/create': () => ({ project: project('wrong', [input.folders[0]]) }),
  });
  await assert.rejects(startCodexSession(wrong, input), /文件夹/);
  assert.deepEqual(wrong.methods(), ['account/read', 'project/list', 'project/create']);
});

test('Codex rejects substituted model, effort, workspace roots, cwd or thread metadata before naming', async () => {
  for (const mismatch of [
    { model: 'other' },
    { reasoningEffort: 'low' },
    { runtimeWorkspaceRoots: ['E:/Other'] },
    { thread: { cwd: input.folders[1] } },
    { thread: { projectId: 'other' } },
    { thread: { ephemeral: true } },
    { thread: { parentThreadId: 'parent' } },
  ]) {
    const client = fixture({
      'thread/start': (params) => {
        const result = started(params, 'thread');
        return { ...result, ...mismatch, thread: { ...result.thread, ...mismatch.thread } };
      },
    });
    await assert.rejects(startCodexSession(client, input), /未入群/);
    assert.deepEqual(
      client.methods().filter((m) => m !== 'config/read'),
      ['account/read', 'project/list', 'thread/start'],
    );
  }
});

test('Codex rejects a failed or inconsistent thread/read without starting a replacement thread', async () => {
  for (const mismatch of [{ id: 'other' }, { projectId: 'other' }, { name: 'other' }, null]) {
    const client = fixture({
      'thread/read': ({ threadId }) => {
        if (!mismatch) throw Error('read failure');
        return { thread: { id: threadId, name: input.title, projectId: 'existing', ...mismatch } };
      },
    });
    await assert.rejects(startCodexSession(client, input), mismatch ? /未确认/ : /read failure/);
    assert.equal(client.sent('thread/start').length, 1);
    assert.equal(client.sent('thread/read').length, 1);
  }
});

test('Codex checks the saved project ID and current roots before using a receipt', async () => {
  const receipt = (await startCodexSession(fixture(), input)).codexProject;
  for (const [current, expected] of [
    [project('existing', reversed), true],
    [project('other'), false],
    [project('existing', [input.folders[0]]), false],
    [null, false],
  ] as const) {
    const client = fixture({ 'project/read': () => ({ project: current }) });
    assert.equal(await checkCodexProject(client, receipt), expected);
    assert.deepEqual(client.sent('project/read'), [{ projectId: 'existing' }]);
  }
  const missing = fixture({
    'project/read': () => {
      throw Error('deleted');
    },
  });
  await assert.rejects(checkCodexProject(missing, receipt), /deleted/);
  assert.deepEqual(missing.methods(), ['project/read']);
});

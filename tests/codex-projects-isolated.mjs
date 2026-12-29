// Uses a temporary App Server home without signing in, sending a prompt or touching real projects.
// Run with: node tests/codex-projects-isolated.mjs [path/to/codex.exe]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locateCodexBinary } from '../packages/server/src/adapters/codex.ts';
import { codexClient } from '../packages/server/src/adapters/codex-rpc.ts';
import {
  verifyCreatedThread,
  startCodexSession,
  checkCodexProject,
  codexModels,
} from '../packages/server/src/adapters/codex-projects.ts';

const binary = await locateCodexBinary(process.argv[2]);
assert.ok(binary, 'Codex CLI required');
const original = process.cwd();
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-projects-')));
const folders = ['示例 A', 'src B'].map((dir) => path.join(root, dir));
const home = path.join(root, 'home');
for (const dir of [...folders, home]) fs.mkdirSync(dir);
for (const key of Object.keys(process.env)) {
  if (/^(CODEX_|OPENAI_|ANTIGRAVITY_|AGENT_CHAT_)/i.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  CODEX_HOME: home,
  CODEX_SQLITE_HOME: home,
  CODEX_LOG_DIR: home,
  HOME: root,
  USERPROFILE: root,
  LOCALAPPDATA: root,
  OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
});
if (process.platform === 'win32')
  fs.writeFileSync(path.join(home, 'config.toml'), "[windows]\nsandbox='elevated'\n");
process.chdir(root);
let client = codexClient(binary);
try {
  await client.initialize();
  assert.equal((await client.call('project/list', {})).data.length, 0);
  const option = (await codexModels(client)).find((item) => item.efforts.includes('high'));
  assert.ok(option);
  // Only account identity is simulated. All project and thread methods go to the installed CLI.
  const isolated = {
    call: (method, params) =>
      method === 'account/read'
        ? Promise.resolve({ account: { type: 'chatgpt' }, userId: 'isolated-fixture' })
        : client.call(method, params),
  };
  const first = await startCodexSession(isolated, {
    title: '新成员',
    projectName: '测试项目',
    folders,
    model: option.id,
    effort: 'high',
  });
  const settings = await client.call('config/read', {});
  assert.deepEqual(Object.keys(settings.config.projects), [folders[0]]);
  assert.equal(settings.config.projects[folders[0]].trust_level, 'trusted');
  const other = await startCodexSession(isolated, {
    title: '另一位成员',
    projectName: '另一个名称',
    folders: [...folders].reverse(),
  });
  const empty = await startCodexSession(isolated, {
    title: '默认目录',
    projectName: '默认项目',
    folders: [],
    defaultDirectory: root,
  });
  assert.notEqual(first.nativeSessionId, other.nativeSessionId);
  assert.equal(first.codexProject.projectId, other.codexProject.projectId);
  assert.equal(empty.codexProject.projectId, null);
  assert.equal((await client.call('project/list', {})).data.length, 1);
  await client.close();
  client = codexClient(binary);
  await client.initialize();
  for (const created of [first, other, empty]) {
    assert.ok(await checkCodexProject(client, created.codexProject));
    assert.ok(await verifyCreatedThread(isolated, created));
    const changed = {
      call: async (method) => {
        assert.equal(method, 'account/read');
        return { account: { type: 'chatgpt' }, userId: 'other' };
      },
    };
    assert.equal(await verifyCreatedThread(changed, created), false);
    await assert.rejects(verifyCreatedThread({ call: async () => ({ account: null }) }, created), /登录/);
    const threadId = created.nativeSessionId;
    const { thread } = await client.call('thread/read', { threadId });
    assert.equal(thread.projectId, created.codexProject.projectId);
    assert.equal(thread.name, created.nativeTitle);
    assert.equal((await client.call('thread/turns/list', { threadId, limit: 1 })).data.length, 0);
    const resumed = await client.call('thread/resume', {
      threadId,
      excludeTurns: true,
      ...(created === empty ? { sandbox: 'read-only', approvalPolicy: 'never' } : {}),
    });
    assert.equal(resumed.thread.cwd, created.projectPath);
    assert.equal(resumed.thread.projectId, created.codexProject.projectId);
    assert.equal(resumed.sandbox.type, created === empty ? 'readOnly' : 'workspaceWrite');
    assert.deepEqual(new Set(resumed.runtimeWorkspaceRoots), new Set(created.codexProject.roots));
  }
  console.log('Codex isolated: one project, two root orders, one unassigned thread, all three resumed empty');
} finally {
  await client.close();
  process.chdir(original);
  // Allow the native file watchers to release handles on Windows.
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
}

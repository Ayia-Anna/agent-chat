// Opt-in: temporary project only. A second authenticated app-server holds the original thread.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { locateCodexBinary } from '../packages/server/src/adapters/codex.ts';
import { codexClient, CodexRun } from '../packages/server/src/adapters/codex-rpc.ts';
import { startCodexSession } from '../packages/server/src/adapters/codex-projects.ts';
import { desktopHasProjectWrite } from '../packages/server/src/adapters/codex-desktop.ts';
import { readFileSync } from 'node:fs';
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

const id = session.nativeSessionId;
const project = session.codexProject;
async function run(mode, owner) {
  const key = randomUUID().slice(0, 8);
  const file = mode + '.txt';
  const prompt =
    mode === 'seed'
      ? 'Do not use tools. Reply only ' + key
      : 'In the current temporary project use apply_patch to create only ' +
        file +
        ' containing exactly ' +
        key +
        '. Do not access anything else. Then reply only ' +
        key;
  let released = false;
  const result = await new CodexRun(90000).submit(binary, {
    binding: session,
    deliveryId: 'del_' + randomUUID().slice(0, 8),
    nativeOutput: true,
    roomId: 'fixture',
    isDemo: false,
    recipientDisplayName: '分支验证',
    authorDisplayName: '测试',
    envelopeText: prompt,
    promptText: prompt,
    codexProject: project,
    onCodexWait(reason) {
      console.log(mode, reason);
      assert.ok(['release', 'held'].includes(mode));
      assert.equal(reason, 'codex_write');
      released = true;
      if (mode === 'release') void owner.close(600);
    },
    canSubmit: () => true,
    isRunning: () => true,
  });
  console.log(mode, result.state, result.errorText ?? '');
  if (mode === 'held') {
    assert.ok(released);
    assert.equal(result.state, 'failed');
    assert.match(result.errorText, /未发送/);
    assert.equal((await owner.call('thread/queue/list', { threadId: id, limit: 1 })).data.length, 0);
    return;
  }
  assert.equal(released, mode === 'release');
  assert.equal(result.state, 'candidate');
  assert.ok(result.immediateReplyText.includes(key));
  if (mode !== 'seed') assert.equal(readFileSync(path.join(cwd, file), 'utf8').trim(), key);
}
await run('seed');
for (const sandbox of ['workspace-write', 'read-only']) {
  const owner = codexClient(binary);
  try {
    await owner.initialize();
    const resumed = await owner.call('thread/resume', {
      threadId: id,
      excludeTurns: true,
      sandbox,
      approvalPolicy: 'never',
      runtimeWorkspaceRoots: [cwd],
    });
    assert.equal(resumed.thread.id, id);
    await wait(900);
    console.log('owner', sandbox, resumed.sandbox.type, 'reuse', desktopHasProjectWrite(id, project));
    assert.equal(desktopHasProjectWrite(id, project), sandbox === 'workspace-write');
    if (sandbox === 'workspace-write') await run('reuse');
    else {
      await run('held', owner);
      await run('release', owner);
    }
  } finally {
    await owner.close(600);
  }
}
console.log('PASS same thread desktop reuse and automatic write recovery');

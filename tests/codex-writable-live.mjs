// Opt-in. Writes only inside a new temporary project. The isolated room can be
// reopened after its first thread has been selected in Codex Desktop.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { AdapterRegistry, openDatabase, RoomScheduler, RoomStore } from '../packages/server/src/index.ts';
import { inviteNewSession } from '../packages/server/src/session-invites.ts';
import { locateCodexBinary } from '../packages/server/src/adapters/codex.ts';

const [flag, mode, previous] = process.argv.slice(2);
assert.equal(flag, '--live');
assert.ok(['direct', 'desktop', 'continue'].includes(mode));
const tmp = fs.realpathSync.native(os.tmpdir());
const root = previous ? fs.realpathSync.native(previous) : fs.mkdtempSync(path.join(tmp, 'ac-write-'));
assert.equal(path.dirname(root), tmp);
assert.match(path.basename(root), /^ac-write-[a-zA-Z0-9]{6}$/);
assert.equal(!previous, mode === 'direct');
const cwd = path.join(root, 'workspace');
const db = openDatabase(path.join(root, 'test.sqlite'));
const store = new RoomStore(db);
const adapters = new AdapterRegistry();
const scheduler = new RoomScheduler(store, adapters, undefined, true);
const fixture = path.join(root, 'fixture.json');
console.log(root);
try {
  if (!previous) {
    fs.mkdirSync(cwd);
    const product = 'codex';
    const projectName = '项目写入验证 ' + path.basename(root);
    store.setConnectorConfig(product, true, await locateCodexBinary());
    store.createProject('live', projectName, [cwd]);
    const roomId = store.createRoom({ mode: 'live', name: '写入验证', projectName, budgetTotal: 10 }).id;
    const { member } = await inviteNewSession(store, adapters, roomId, {
      product,
      projectName,
      folders: [cwd],
      title: '项目写入验证',
      requestId: randomUUID(),
      ...store.workspaceIndex('live').projectVersions[projectName],
    });
    fs.writeFileSync(
      fixture,
      JSON.stringify({ roomId, memberId: member.memberId, token: randomUUID().slice(0, 8) }),
    );
  }
  const { roomId, memberId, token } = JSON.parse(fs.readFileSync(fixture, 'utf8'));
  const session = () => store.getBinding(store.getMember(memberId).bindingId).nativeSessionId;
  const original = session();
  console.log('before', original);
  const marker = path.join(cwd, mode + '.txt');
  assert.ok(!fs.existsSync(marker));
  const nonce = randomUUID().slice(0, 8);
  const text =
    '这是一个隔离的工作区写入验证。只用 apply_patch 在项目根目录新增 ' +
    mode +
    '.txt，纯文本内容只写 ' +
    nonce +
    '。' +
    (mode === 'direct' ? '请在本会话记住测试代号 ' + token + '，不要写入文件。' : '') +
    '成功后仅回复 OK 和最初的测试代号。不要做其他操作。';
  const sent = scheduler.sendMessage({
    roomId,
    text,
    mode: 'mention',
    confirmedPreview: true,
    nativeOutput: true,
    responderMemberIds: [memberId],
  });
  assert.ok(sent.ok, sent.error);
  const id = sent.deliveries[0].id;
  console.log('delivery', id);
  let prev, result;
  for (let n = 0; n < 360; n++) {
    await scheduler.pollNativeReplies();
    result = store.getDelivery(id);
    if (prev !== result.state) {
      console.log(result.state, result.nativeTurnId, result.errorText?.slice(0, 135), session());
      prev = result.state;
    }
    if (['published', 'failed', 'ambiguous', 'cancelled', 'unknown_submit'].includes(result.state)) break;
    await wait(500);
  }
  console.log('after', session(), { branch: !!result.codexBranch, written: fs.existsSync(marker) });
  assert.equal(result.state, 'published');
  assert.equal(fs.readFileSync(marker, 'utf8').trim(), nonce);
  const messages = store.listMessages(roomId).filter((m) => m.sourceDeliveryId === id);
  assert.equal(messages.length, 1);
  assert.ok(messages[0].text.includes(token), 'original history missing');
  assert.equal(result.attemptCount, 1);
  assert.equal(session() !== original, mode === 'desktop');
  assert.equal(!!result.codexBranch, mode === 'desktop');
  console.log('PASS', mode, 'file, history, unique reply, single attempt');
} finally {
  scheduler.detach();
  await scheduler.drain();
  await adapters.codex.closeReaders();
  db.close();
}

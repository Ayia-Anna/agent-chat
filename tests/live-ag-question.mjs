// Opt-in real account test. One new native
// conversation, no existing chat DB, no retries of uncertain submissions.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentChatMcpHandler,
  RoomStore,
  RoomScheduler,
  AdapterRegistry,
  openDatabase,
  createHttpServer,
} from '../packages/server/src/index.ts';
import { inviteNewSession, newSessionOptions } from '../packages/server/src/session-invites.ts';

const [flag, product] = process.argv.slice(2);
assert.equal(flag, '--live');
assert.ok(['antigravity'].includes(product));
const closeTest = process.argv.includes('--close');
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-queue-')));
assert.ok(
  path.dirname(root) === fs.realpathSync.native(os.tmpdir()) &&
    /^agent-chat-queue-\w+$/.test(path.basename(root)),
);
const file = path.join(root, 'test.sqlite');
const privateDir = path.join(os.homedir(), '.agent-chat', 'private');
const stamp = (...a) => console.log(new Date().toISOString().slice(11, 23), product, ...a);
async function service() {
  const adapters = new AdapterRegistry(null, true),
    store = new RoomStore(openDatabase(file));
  store.setConnectorConfig(product, true);
  const scheduler = new RoomScheduler(store, adapters, undefined, true);
  const mcp = new AgentChatMcpHandler(store, scheduler);
  const keys = JSON.parse(fs.readFileSync(path.join(privateDir, 'service-43120.json'), 'utf8'));
  const server = createHttpServer(store, scheduler, adapters, mcp, {
    port: 43120,
    hookToken: keys.hook,
    mcpToken: keys.mcp,
    sidecarToken: keys.sidecar,
  });
  await server.listen();
  try {
    const folders = [root];
    const projectName = '提问验证 ' + randomUUID().slice(0, 6);
    if (folders.length) store.createProject('live', projectName, folders);
    const roomId = store.createRoom({ mode: 'live', projectName, name: '原生提问测试', budgetTotal: 10 }).id;
    const base = {
      product,
      folders,
      projectName,
      confirmUserNotification: true,
      ...store.workspaceIndex('live').projectVersions[projectName],
      title: '原生提问验证 ' + product,
      requestId: randomUUID(),
    };
    const invite = (body) => inviteNewSession(store, adapters, roomId, { ...base, ...body });
    const options = await newSessionOptions(store, adapters, roomId, product);
    if (options.prepare) await invite({ prepare: true });
    const { member } = await invite({
      model: process.env.AC_TEST_MODEL || 'gemini-4-neon',
      effort: process.env.AC_TEST_EFFORT,
    });
    stamp('created', member.modelOverride || member.model || 'default', member.effortOverride);
    if (!process.env.AC_TEST_MODEL && !process.env.AC_TEST_EFFORT)
      assert.equal(member.effortOverride, 'medium');
    const { memberId } = member;
    stamp(root);

    const code = randomUUID().slice(0, 6);
    const send = (text, target = memberId, deliveryMode = 'queue') => {
      const sent = scheduler.sendMessage({
        roomId,
        mode: 'mention',
        confirmedPreview: true,
        text,
        deliveryMode,
        responderMemberIds: [target],
      });
      assert.ok(sent.ok, sent.error);
      return sent.deliveries[0].id;
    };
    const origin = 'http://127.0.0.1:43120/v1/';
    const request = async (route, body) => {
      const response = await fetch(origin + route, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + server.bearerToken, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      });
      assert.ok(response.ok, 'API ' + response.status);
      return response.json();
    };
    const binding = store.getBinding(member.bindingId);
    const checkOld = async (id) => {
      const claim = store.db.prepare('SELECT claimed_at FROM sidecar_claims WHERE delivery_id=?').get(id);
      assert.ok(claim);
      for (let i = 0; i < 30; i++) {
        if (await adapters.antigravity.closedTurnFinished(binding, id, claim.claimed_at)) {
          stamp('historical notice finished');
          return;
        }
        await wait(600);
      }
      assert.fail('old notice not recognized');
    };
    if (closeTest) {
      const second = await invite({
        requestId: randomUUID(),
        title: '队列下一位',
        model: member.modelOverride,
        effort: member.effortOverride,
      });
      const first = send(
        '独立的结束等待测试。这一条读取后将被房主关闭。无需操作文件或调用其他工具，仅在原对话输出 STOP-' +
          code +
          ' 即可。如果 room_reply 返回已关闭，不要再试。',
      );
      const until = async (check) => {
        const deadline = Date.now() + 110000;
        while (!check()) {
          assert.ok(Date.now() < deadline, 'timeout');
          await wait(280);
          await scheduler.pollNativeReplies();
        }
      };
      await until(() => store.getDelivery(first).recipientRead);
      const d = store.getDelivery(first);
      await request('rooms/' + roomId + '/deliveries/' + first + '/review', {
        action: 'close',
        state: d.state,
        updatedAt: d.updatedAt,
      });
      assert.ok(store.getDelivery(first).awaitingNativeExit);
      const next = send('请通过 room_reply 只回复 NEXT-' + code + '，不要访问文件。', second.member.memberId);
      const queued = store.getDelivery(next);
      const blocker = store.deliveryMap(roomId, [queued.messageId]).get(queued.messageId)[0].blockedBy;
      stamp('closed', queued.state, blocker);
      assert.match(blocker, /原会话结束/);
      assert.equal(store.getDelivery(next).attemptCount, 0);
      await until(() => !store.getDelivery(first).awaitingNativeExit);
      stamp('released', store.getDelivery(next).state);
      await until(() => store.getDelivery(next).state === 'published');
      assert.equal(store.listMessages(roomId).filter((m) => m.sourceDeliveryId).length, 1);
      assert.ok(
        store
          .listMessages(roomId)
          .at(-1)
          .text.includes('NEXT-' + code),
      );
      const later = send('历史轮次验证。仅调用 room_reply 回复 LATER-' + code + '。不要读写文件。');
      await until(() => store.getDelivery(later).state === 'published');
      await checkOld(first);
      return;
    }
    let supplement;
    const id = send(
      '这是原生表单测试。请先调用你内置的 ask_question 工具弹出一个原生单选问题 Color?，选项为 RED、GREEN、BLUE 三个英文词，等待我选择，禁止代选。不要用 room_ask，不读写文件。收到选项后再用 room_reply 只回复选中的英文词。若无内置提问工具，直接用 room_reply 回复 NO_TOOL。',
    );
    let answered = false,
      prev;
    for (let n = 0; n < 220; n++) {
      await scheduler.pollNativeReplies();
      const d = store.getDelivery(id);
      const status = d.state + (d.recipientRead ? '/read' : '');
      if (status !== prev) stamp(status);
      prev = status;
      if (['published', 'failed', 'cancelled', 'unknown_submit'].includes(d.state)) break;
      const { interactions } = await request('rooms/' + roomId + '/interactions');
      for (const q of interactions) {
        if (q.deliveryId !== id || answered) continue;
        stamp(
          q.kind,
          q.questions[0].options?.map((o) => o.label),
        );
        assert.equal(
          (await request('rooms?mode=live')).rooms.find((r) => r.id === roomId).pendingQuestions,
          1,
        );
        assert.equal(q.kind, 'question');
        const field = q.questions[0];
        assert.ok(field.options.some((o) => o.label === 'GREEN'));
        if (process.argv.includes('--supplement')) {
          supplement = send(
            '仅用于验证立即补充。请保持原选择题并等待用户回答，不要另提问题。收到选择后，原消息回复选中的英文单词，这条补充只回复 ACK。',
            memberId,
            'steer',
          );
          for (let j = 0; j < 30 && store.getDelivery(supplement).state !== 'accepted'; j++) {
            await wait(400);
            await scheduler.pollNativeReplies();
          }
          stamp('supplement', store.getDelivery(supplement).state);
          assert.equal(store.getDelivery(supplement).state, 'accepted');
          await wait(1800);
          await scheduler.pollNativeReplies();
          assert.ok(
            (await request('rooms/' + roomId + '/interactions')).interactions.some((i) => i.id === q.id),
            'parent question disappeared',
          );
        }
        await request('interactions/' + q.id + '/answer', { answers: { [field.id]: ['GREEN'] } });
        answered = true;
      }
      await wait(600);
    }
    const reply = store.listMessages(roomId).find((m) => m.sourceDeliveryId === id)?.text;
    stamp('reply', reply?.slice(0, 120));
    assert.ok(answered && reply?.includes('GREEN'));
    if (supplement) {
      for (let j = 0; j < 90 && store.getDelivery(supplement).state !== 'published'; j++) {
        await wait(600);
        await scheduler.pollNativeReplies();
      }
      stamp('supplement result', store.getDelivery(supplement).state);
      assert.equal(store.getDelivery(supplement).state, 'published');
      await checkOld(id);
    }
  } finally {
    scheduler.detach();
    await server.close();
    await scheduler.drain();
    store.db.close();
  }
}
await service();
stamp('PASS');

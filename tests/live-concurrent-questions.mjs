// node tests/live-concurrent-questions.mjs --live kimi-code <absolute CLI path>
// Two identical native prompts in different test rooms. Answer the newer one first.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { openLiveRoom } from './live-room-fixture.mjs';

const { url, store, api, log, createRoom, invite, send, scheduler, close } = await openLiveRoom([
  'kimi-code',
]);
const prompt =
  '这是独立交互测试，请先调用内置 AskUserQuestion 一次。题目 Color?，单选，标签依次为 RED、BLUE、GREEN。收到我的选择后仅返回我选择的英文标签。不要访问文件、运行命令或调用其他工具。';

async function until(check) {
  const end = Date.now() + 90000;
  do {
    await scheduler.pollNativeReplies();
    if (await check()) return;
    await wait(150);
  } while (Date.now() < end);
  assert.fail('timed out waiting for native question or answer');
}
const questions = async (group) => (await api('rooms/' + group.roomId + '/interactions')).interactions;
let error, ui;
try {
  const groups = [];
  for (const name of ['First', 'Second']) {
    const roomId = createRoom(name);
    const member = await invite(roomId, name);
    groups.push({ name, roomId, member, session: store.getBinding(member.bindingId).nativeSessionId });
  }
  assert.notEqual(groups[0].session, groups[1].session);
  for (const group of groups) group.id = send(group.member, prompt);
  await until(async () => {
    for (const g of groups) {
      const forms = await questions(g);
      assert.ok(
        ['submitting', 'pending', 'queued_not_woken', 'accepted', 'running'].includes(
          store.getDelivery(g.id).state,
        ),
      );
      if (!forms.length) return false;
      assert.equal(forms.length, 1);
      const [item] = forms;
      assert.ok(item.kind === 'question' && item.questions.length === 1 && !item.questions[0].multiple);
      assert.ok(
        item.roomId === g.roomId &&
          item.deliveryId === g.id &&
          item.memberId === g.member.memberId &&
          item.nativeSessionId === g.session,
      );
      const labels = item.questions[0].options.map((o) => o.label);
      assert.ok(['RED', 'BLUE', 'GREEN'].every((label) => labels.includes(label)));
      g.item = item;
    }
    return true;
  });
  const counts = async () => (await api('rooms?mode=live')).rooms.map((r) => r.pendingQuestions).sort();
  assert.deepEqual(await counts(), [1, 1]);
  groups.sort((a, b) => a.item.createdAt.localeCompare(b.item.createdAt));
  assert.notEqual(groups[0].item.id, groups[1].item.id);
  log(
    'both pending, arrival order',
    groups.map((g) => g.name),
  );
  if (process.env.AC_TEST_WEB) {
    const { spawn } = await import('node:child_process');
    ui = spawn(
      'python',
      ['-X', 'utf8', 'tests/live_question_badges.py', url, groups[1].name, groups[0].name],
      { windowsHide: true, stdio: ['pipe', 'inherit', 'inherit'] },
    );
  }
  for (const [g, color] of [
    [groups[1], 'BLUE'],
    [groups[0], 'RED'],
  ]) {
    const {
      id,
      questions: [field],
    } = g.item;
    if (!ui) await api('interactions/' + id + '/answer', { answers: { [field.id]: [color] } });
    await until(() => store.getDelivery(g.id).state === 'published');
    assert.equal((await questions(g)).length, 0);
    assert.deepEqual(await counts(), g === groups[1] ? [0, 1] : [0, 0]);
    const replies = store.listMessages(g.roomId).filter((m) => m.sourceDeliveryId);
    assert.ok(
      replies.length === 1 &&
        replies[0].sourceDeliveryId === g.id &&
        replies[0].fromMemberId === g.member.memberId,
    );
    assert.ok(replies[0].text.trim() === color, 'native reply did not match the selected color');
    assert.equal(store.getRoom(g.roomId).budgetRemaining, 5);
    log('published', g.name, color);
    if (g === groups[1]) {
      const older = groups[0];
      assert.deepEqual(
        (await questions(older)).map((i) => i.id),
        [older.item.id],
      );
      assert.equal(store.getDelivery(older.id).state, 'running');
      assert.ok(!store.listMessages(older.roomId).some((m) => m.sourceDeliveryId));
      log('older question still pending');
      ui?.stdin.end('continue\n');
    }
  }
  if (ui) {
    await until(() => ui.exitCode !== null);
    assert.equal(ui.exitCode, 0);
  }
  log('PASS');
} catch (e) {
  error = e;
} finally {
  if (ui && ui.exitCode === null) ui.kill();
  await close(error);
}

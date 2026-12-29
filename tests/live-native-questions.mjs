// node tests/live-native-questions.mjs --live kimi-code|deepseek-harness|opencode <absolute CLI path> [ask|steer|both|plan]
// For OpenCode pass AC_TEST_ENDPOINT and AC_TEST_AUTH for a temporary authenticated service.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { openLiveRoom } from './live-room-fixture.mjs';
import { openDiscovery } from '../packages/server/src/adapters/process.ts';

// Only the new test session changes mode. The next Agent Chat delivery must
// resume that session and surface the host's own exit-plan decision.
async function enablePlanMode(sessionId, cwd) {
  const client = openDiscovery(process.argv[4], ['acp']);
  let seq = 0;
  async function req(method, params) {
    const id = ++seq;
    const pending = client.wait(id, 15000);
    client.send({ jsonrpc: '2.0', method, id, params });
    const result = (await pending)?.result;
    assert.ok(result, method + ' failed');
    return result;
  }
  try {
    const init = await req('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const caps = init.agentCapabilities?.sessionCapabilities;
    const state = await req(caps?.resume ? 'session/resume' : 'session/load', {
      sessionId,
      cwd,
      mcpServers: [],
    });
    const mode = state.configOptions.find((c) => c.category === 'mode');
    assert.ok(mode.options.some((o) => o.value === 'plan'));
    const result = await req('session/set_config_option', { sessionId, configId: mode.id, value: 'plan' });
    assert.ok(result.configOptions.some((c) => c.id === mode.id && c.currentValue === 'plan'));
    if (caps?.close) await req('session/close', { sessionId });
  } finally {
    await client.close();
  }
}

const scenario = process.argv[5] || 'both';
assert.ok(
  ['both', 'ask', 'steer'].includes(scenario) || (scenario === 'plan' && process.argv[3] === 'kimi-code'),
);
const { product, folder, store, api, log, token, createRoom, invite, send, scheduler, close } =
  await openLiveRoom(['kimi-code', 'deepseek-harness', 'opencode']);
const oc = product === 'opencode',
  kimi = product === 'kimi-code';
let error;
try {
  const roomId = createRoom('Native questions');
  const member = await invite(roomId, 'Question test');
  const session = store.getBinding(member.bindingId).nativeSessionId;
  async function run(kind) {
    const plan = kind === 'plan',
      ask = kind !== 'steer';
    if (plan) await enablePlanMode(session, folder);
    let selected = kimi ? ['BLUE'] : ['BLUE', 'GREEN'];
    const name = kimi ? 'AskUserQuestion' : oc ? 'question' : 'ask_user_question';
    const multi = kimi ? '单选' : oc ? '多选，multiple=true' : '多选，multi_select=true';
    const prompt = plan
      ? '这是计划交互测试。用一句话拟定一个蓝色配色的计划，仅可写入本临时会话专用的计划文件。立即用 ExitPlanMode 提交该计划一次。用户拒绝后只回复 REJECTED，不要实施计划，不要再提交计划。不许执行命令或操作其他文件。'
      : ask
        ? '这是一个交互测试。第一步必须调用内置 ' +
          name +
          ' 工具向我提问一次，题目 Color?，' +
          multi +
          '，选项标签依次为 RED、BLUE、GREEN。等工具返回后只回复我实际选中的英文标签，以空格分隔。请勿自行作答、读写文件或调用其他工具。'
        : '这是独立测试。请只回复 START-' + token + '。不要调用工具或读写文件。';
    const ids = [send(member, prompt)];
    let state = '',
      answered = 0;
    const end = Date.now() + 120000;
    while (Date.now() < end) {
      await scheduler.pollNativeReplies();
      const ds = ids.map((id) => store.getDelivery(id));
      const next = ds.map((d) => d.state + ' ' + (d.reasonCode || '')).join(' | ');
      if (next !== state) log(kind, (state = next));
      if (plan && ds[0].state === 'cancelled' && ds[0].reasonCode === 'passed') {
        assert.ok(answered === 1 && ds[0].errorText === '已拒绝计划，本轮未执行');
        assert.equal((await api('rooms/' + roomId + '/interactions')).interactions.length, 0);
        assert.ok(!store.listMessages(roomId).some((m) => m.sourceDeliveryId === ids[0]));
        assert.equal(store.getRoom(roomId).budgetRemaining, 5);
        log(kind, 'PASS', 'rejected without a fabricated reply');
        return;
      }
      if (ds.some((d) => ['failed', 'cancelled', 'unknown_submit', 'ambiguous'].includes(d.state)))
        throw Error('Unconfirmed delivery');
      if (ds.every((d) => d.state === 'published')) break;
      if (!ask && ids.length === 1 && (oc ? ['running', 'accepted'] : ['running']).includes(ds[0].state)) {
        ids.push(
          send(
            member,
            '立即补充前面的测试，保留 START 测试码，同时在最终答案中追加 EXTRA-' +
              token +
              '。不要调用工具或读写文件。',
            'steer',
          ),
        );
      }
      if (ask) {
        const { interactions } = await api('rooms/' + roomId + '/interactions');
        for (const item of interactions) {
          assert.ok(item.deliveryId === ids[0] && item.nativeSessionId === session);
          assert.ok(
            item.kind === 'question' && item.questions.length === 1 && !answered,
            'unexpected question',
          );
          assert.equal((await api('rooms?mode=live')).rooms.find((r) => r.id === roomId).pendingQuestions, 1);
          const q = item.questions[0];
          const choices = q.options?.map((o) => o.label);
          log('form', !!q.multiple, choices?.length);
          if (plan) {
            const rejection = choices?.find((x) => /^reject\b|^拒绝/i.test(x));
            assert.ok(rejection, 'no explicit plan rejection');
            selected = [rejection];
          }
          assert.ok(
            !!q.multiple === !kimi && selected.every((s) => choices?.includes(s)),
            'unexpected choices',
          );
          await api('interactions/' + item.id + '/answer', { answers: { [q.id]: selected } });
          answered++;
        }
      }
      await wait(ask ? 250 : 100);
    }
    assert.ok(ids.every((id) => store.getDelivery(id)?.state === 'published'));
    const replies = store.listMessages(roomId).filter((m) => ids.includes(m.sourceDeliveryId));
    const text = replies.map((m) => m.text).join(' ');
    if (ask) {
      const correct = plan
        ? text.includes('REJECTED')
        : selected.every((s) => text.includes(s)) && !text.includes('RED');
      assert.ok(answered === 1 && replies.length === 1 && correct, 'incorrect native answer');
      assert.equal((await api('rooms/' + roomId + '/interactions')).interactions.length, 0);
    } else {
      assert.ok(
        ids.length === 2 && text.includes('START-' + token) && text.includes('EXTRA-' + token),
        'missing supplement',
      );
    }
    assert.ok(store.getBinding(member.bindingId).nativeSessionId === session);
    const count = store.listMessages(roomId).filter((m) => m.sourceDeliveryId).length;
    assert.equal(store.getRoom(roomId).budgetRemaining, 6 - count);
    log(kind, 'PASS', ask ? selected.join('+') : replies.length + ' reply/replies');
  }
  for (const kind of scenario === 'both' ? ['ask', 'steer'] : [scenario]) await run(kind);
} catch (e) {
  error = e;
} finally {
  await close(error);
}

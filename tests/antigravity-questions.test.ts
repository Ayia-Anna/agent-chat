import { antigravityEffort, antigravityModelId } from '../packages/server/src/adapters/antigravity-models.ts';
import { antigravityModels } from '../packages/server/src/profiles.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { AdapterRegistry, RoomScheduler, RoomStore, openDatabase } from '../packages/server/src/index.ts';
import { answerInteraction, listInteractions } from '../packages/server/src/interactions.ts';

type Obj = Record<string, unknown>;
const askQuestion = {
  questions: [
    {
      question: '选择区域',
      options: [
        { id: 'sh', text: '上海' },
        { id: 'cd', text: '成都' },
      ],
    },
    {
      question: '偏好',
      isMultiSelect: true,
      options: [
        { id: 'a', text: '阅读' },
        { id: 'b', text: '游泳' },
      ],
    },
  ],
};

async function fixture(t: TestContext) {
  const store = new RoomStore(openDatabase(':memory:'));
  const roomId = store.createRoom({ name: 'test', projectName: '', mode: 'live', budgetTotal: 5 }).id;
  const scheduler = new RoomScheduler(store, new AdapterRegistry());
  const calls: { cascadeId: string; interaction: Obj }[] = [];
  const sessions = new Map<string, ReturnType<typeof steps>>();
  const state = { disconnect: false, withdraw: false, extra: false };
  function steps(notice: string, id: string) {
    const metadata = (stepIndex: number) => ({
      executionId: 'exec',
      sourceTrajectoryStepInfo: { trajectoryId: 'trajectory', cascadeId: id, stepIndex },
    });
    return {
      firstStep: { metadata: metadata(15), userInput: { userResponse: notice } },
      step: {
        metadata: metadata(16),
        type: 'CORTEX_STEP_TYPE_ASK_QUESTION',
        status: 'CORTEX_STEP_STATUS_WAITING',
        requestedInteraction: { askQuestion } as Obj,
      } as {
        metadata: ReturnType<typeof metadata>;
        type: string;
        status: string;
        requestedInteraction: Obj;
      } & Obj,
    };
  }
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const p = JSON.parse(Buffer.concat(parts).toString());
    const id = p.conversationId ?? p.cascadeId;
    const data = sessions.get(id);
    if (
      !data ||
      req.headers['x-antigravity-csrf-token'] !== 'test' ||
      !req.url?.startsWith('/exa.language_server_pb.LanguageServerService/')
    )
      return res.writeHead(403).end();
    const reply = (value: unknown) => res.end(JSON.stringify(value));
    switch (req.url.split('/').pop()) {
      case 'GetConversationMetadata':
        return reply({
          metadata: { rootConversationId: id },
          trajectoryId: 'trajectory',
          numSteps: state.extra ? 18 : 17,
        });
      case 'GetTrajectoryTurns':
        if (state.extra && p.stepIndices[0] === 17)
          return reply({
            turns: [
              {
                startStepIndex: 17,
                firstStep: {
                  metadata: {
                    executionId: 'extra',
                    sourceTrajectoryStepInfo: { trajectoryId: 'trajectory', cascadeId: id, stepIndex: 17 },
                  },
                  userInput: { userResponse: 'extra' },
                },
              },
            ],
          });
        if (p.stepIndices[0] === 14) return reply({ turns: [] });
        assert.deepEqual(p.stepIndices, [16]);
        return reply({ turns: [{ startStepIndex: 15, firstStep: data.firstStep }] });
      case 'GetCascadeTrajectorySteps':
        assert.equal(p.stepOffset, 16);
        if (state.withdraw) scheduler.pauseRoom(roomId);
        return reply({
          steps: state.extra ? [data.step, { userInput: { userResponse: 'extra' } }] : [data.step],
        });
      case 'HandleCascadeUserInteraction':
        calls.push(p);
        if (state.disconnect) return res.destroy();
        data.step.status = 'CORTEX_STEP_STATUS_DONE';
        return reply({});
      default:
        return res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = { address: '127.0.0.1:' + (server.address() as { port: number }).port, csrf: 'test' };
  const ag = () => new AdapterRegistry(host).antigravity;
  const poll = () => ag().pollInteractions(store);
  t.after(() => {
    server.close();
    scheduler.detach();
    store.db.close();
  });
  async function start(id: string, targetRoom = roomId) {
    const binding = store.upsertBinding({
      product: 'antigravity',
      surface: 'test',
      nativeSessionId: id,
      nativeTitle: id,
      displayName: id,
      projectPath: process.cwd(),
      origin: 'original',
      onlineState: 'auto_reply',
      isDemo: false,
      capabilities: {
        discover: 'pair',
        deliver: 'sidecar',
        wake: 'unverified',
        reply: 'explicit_mcp',
        stream: false,
        cancel: 'manual',
        idempotentSend: false,
        toolIsolation: 'host_policy',
      },
    });
    store.addMembersBatch(targetRoom, [{ bindingId: binding.id }]);
    const member = store.listMembers(targetRoom, false).find((m) => m.bindingId === binding.id)!;
    const sent = scheduler.sendMessage({
      roomId: targetRoom,
      mode: 'mention',
      text: 'test',
      responderMemberIds: [member.memberId],
    });
    assert.ok(sent.ok, sent.error);
    await scheduler.drain();
    const claim = store.claimSidecar()!;
    assert.equal(claim.conversationId, id);
    assert.ok(store.acknowledgeSidecar(claim.deliveryId, claim.receipt, true, 0));
    const native = steps(
      `[Agent Chat] deliveryId=${claim.deliveryId} bindingId=${binding.id} nativeSessionId=${id}. Call room_read then room_reply with the returned challenge.`,
      id,
    );
    sessions.set(id, native);
    return native;
  }
  const pending = () => store.listRooms('live').flatMap((room) => listInteractions(store, room.id));
  const answer = (id: string, answers: Record<string, string[]>) => answerInteraction(store, id, { answers });
  return { start, state, store, roomId, scheduler, calls, answer, pending, poll };
}

test('Antigravity two native conversations, multiple questions and form fields, unique replies', async (t) => {
  const f = await fixture(t);
  await f.start('ag-first');
  const other = f.store.createRoom({ name: 'other', projectName: '', mode: 'live' });
  const second = await f.start('ag-second', other.id);
  second.step.requestedInteraction = {
    elicitation: {
      serverName: 'example',
      mode: 'form',
      message: 'Input',
      requestedSchemaJson: JSON.stringify({
        type: 'object',
        properties: { count: { type: 'integer' } },
        required: ['count'],
      }),
    },
  };
  assert.ok(await f.poll());
  const list = f.pending();
  assert.equal(list.length, 2);
  const firstCard = list.find((i) => i.nativeSessionId === 'ag-first')!;
  const secondCard = list.find((i) => i.nativeSessionId === 'ag-second')!;
  assert.deepEqual(listInteractions(f.store, f.roomId), [firstCard]);
  assert.deepEqual(listInteractions(f.store, other.id), [secondCard]);
  assert.ok(firstCard.questions[1].multiple);
  const counts = () =>
    f.store
      .workspaceIndex('live')
      .rooms.map((r) => r.pendingQuestions)
      .sort();
  assert.deepEqual(counts(), [1, 1]);
  f.state.extra = true;
  await f.poll();
  assert.deepEqual(listInteractions(f.store, f.roomId), [firstCard]);
  assert.ok(f.answer(secondCard.id, { count: ['42'] }));
  assert.deepEqual(counts(), [0, 1]);
  await Promise.all([f.poll(), f.poll()]);
  assert.deepEqual(f.calls, [
    {
      cascadeId: 'ag-second',
      interaction: {
        trajectoryId: 'trajectory',
        stepIndex: 16,
        elicitation: { action: 'accept', contentJson: '{"count":42}' },
      },
    },
  ]);
  assert.deepEqual(
    f.pending().map((i) => i.id),
    [firstCard.id],
  );
  assert.ok(f.answer(firstCard.id, { '0': ['成都'], '1': ['阅读', '游泳', '徒步'] }));
  await f.poll();
  await f.poll();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1], {
    cascadeId: 'ag-first',
    interaction: {
      trajectoryId: 'trajectory',
      stepIndex: 16,
      askQuestion: {
        responses: [
          { ...askQuestion.questions[0], isMultiSelect: false, selectedOptionIds: ['cd'] },
          { ...askQuestion.questions[1], selectedOptionIds: ['a', 'b'], writeInResponse: '徒步' },
        ],
      },
    },
  });
  assert.equal(f.pending().length, 0);
});

test('Antigravity stale, changed or foreign requests cannot receive an answer', async (t) => {
  const f = await fixture(t);
  const a = await f.start('ag-check');
  await f.poll();
  const card = f.pending()[0];
  assert.ok(answerInteraction(f.store, card.id, { skip: true }));
  a.step.requestedInteraction = { permission: { resource: { action: 'command', target: 'pwd' } } };
  await f.poll();
  assert.equal(f.calls.length, 0);
  assert.equal(f.pending()[0].kind, 'approval');
  assert.equal(f.answer(card.id, { decision: ['仅本次允许'] }), false);
  assert.ok(f.answer(f.pending()[0].id, { decision: ['仅本次允许'] }));
  a.step.metadata.executionId = 'other';
  await f.poll();
  assert.equal(f.pending().length, 0);
  a.step.metadata.executionId = 'exec';
  a.step.metadata.sourceTrajectoryStepInfo.trajectoryId = 'other';
  await f.poll();
  assert.equal(f.pending().length, 0);
  a.step.metadata.sourceTrajectoryStepInfo.trajectoryId = 'trajectory';
  Object.assign(a.firstStep.metadata, { createdAt: '2000-01-01T00:00:00Z' });
  await f.poll();
  assert.equal(f.pending().length, 0);
  Object.assign(a.firstStep.metadata, { createdAt: new Date().toISOString() });
  a.firstStep.userInput.userResponse = 'unrelated';
  await f.poll();
  assert.equal(f.pending().length, 0);
  assert.equal(f.calls.length, 0);
});

test('Antigravity cancelling a question is scoped to its current turn and step', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.poll(), false);
  await f.start('ag-skip');
  await f.poll();
  assert.ok(answerInteraction(f.store, f.pending()[0].id, { skip: true }));
  await f.poll();
  assert.deepEqual(f.calls, [
    {
      cascadeId: 'ag-skip',
      interaction: { trajectoryId: 'trajectory', stepIndex: 16, askQuestion: { cancelled: true } },
    },
  ]);
  await f.poll();
  assert.equal(f.pending().length, 0);
});

test('Antigravity owner can allow only once; pausing during a read defers the decision', async (t) => {
  const f = await fixture(t);
  const a = await f.start('ag-once');
  a.step.requestedInteraction = {
    permission: {
      resource: { action: 'command', target: 'pwd' },
      approvalScopeFilter: ['PERMISSION_SCOPE_ONCE'],
    },
  };
  await f.poll();
  assert.ok(f.answer(f.pending()[0].id, { decision: ['仅本次允许'] }));
  f.state.withdraw = true;
  await f.poll();
  assert.equal(f.calls.length, 0);
  f.state.withdraw = false;
  f.scheduler.resumeRoom(f.roomId);
  await f.poll();
  assert.deepEqual(f.calls[0].interaction.permission, { allow: true, scope: 'PERMISSION_SCOPE_ONCE' });
});

test('Antigravity unconfirmed POST is never repeated; external or unsupported requests remain in the host', async (t) => {
  const f = await fixture(t);
  const a = await f.start('ag-disconnect');
  a.step.requestedInteraction = { runCommand: {} };
  a.step.runCommand = { commandLine: 'pwd', cwd: 'E:/workspace' };
  await f.poll();
  assert.match(f.pending()[0].questions[0].question, /pwd/);
  assert.ok(f.answer(f.pending()[0].id, { decision: ['拒绝'] }));
  f.state.disconnect = true;
  await f.poll();
  await f.poll();
  await f.poll();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].interaction.runCommand, {
    confirm: false,
    proposedCommandLine: 'pwd',
    submittedCommandLine: 'pwd',
  });
  assert.equal(f.pending()[0].kind, 'external');
  for (const request of [
    {
      permission: {
        resource: { action: 'file', target: 'path' },
        approvalScopeFilter: ['PERMISSION_SCOPE_GLOBAL'],
      },
    },
    { elicitation: { serverName: 'login', mode: 'url', url: 'https://example.com/' } },
    { openBrowserSetup: {} },
  ]) {
    a.step.requestedInteraction = request;
    await f.poll();
    assert.equal(f.pending().length, 1);
    assert.equal(f.pending()[0].kind, 'external');
    assert.throws(() => f.answer(f.pending()[0].id, { decision: ['仅本次允许'] }));
  }
  a.step.status = 'CORTEX_STEP_STATUS_DONE';
  await f.poll();
  assert.equal(f.pending().length, 0);
});

test('Antigravity uses supported model suffixes for default and explicit effort', (t) => {
  const store = new RoomStore(openDatabase(':memory:'));
  t.after(() => store.db.close());
  const options = antigravityModels(store);
  assert.equal(antigravityModelId('gemini-4-neon'), 'gemini-4-neon-medium');
  assert.equal(antigravityModelId('gemini-4-neon', 'high'), 'gemini-4-neon-high');
  assert.equal(antigravityModelId('gemini-4-hydrogen-tiered'), 'gemini-4-hydrogen-tiered-high');
  assert.equal(antigravityEffort('flash'), undefined);
  assert.equal(antigravityModelId('flash'), 'flash');
  assert.equal(antigravityModelId('custom'), 'custom');
  assert.deepEqual(options.find((o) => o.id === 'gemini-4-hydrogen-tiered')?.efforts, ['high', 'xhigh']);
  assert.deepEqual(options.find((o) => o.id === 'gemini-3.8-flash-tiered')?.efforts, []);
});

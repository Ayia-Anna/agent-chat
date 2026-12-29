import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AdapterRegistry, RoomScheduler, RoomStore, openDatabase } from '../packages/server/src/index.ts';
import { pollClosedTurns } from '../packages/server/src/closed-turns.ts';
import { EnvelopeBuilder } from '../packages/server/src/envelope-builder.ts';
import { MessageIntake } from '../packages/server/src/message-intake.ts';
import { claimSessionWaiters, waitForSession } from '../packages/server/src/repos/session-queue.ts';

async function host(t: TestContext, handle: RequestListener) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
  });
  return '127.0.0.1:' + (server.address() as { port: number }).port;
}

function fixture(t: TestContext, product: 'antigravity' | 'opencode' | 'codex', path = ':memory:') {
  const store = new RoomStore(openDatabase(path));
  const roomId = store.createRoom({ name: 'test', projectName: '', mode: 'live' }).id;
  const binding = store.upsertBinding({
    product,
    surface: 'test',
    nativeSessionId: 'session',
    nativeTitle: product,
    displayName: product,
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
  store.addMembersBatch(roomId, [{ bindingId: binding.id }]);
  const member = store.listMembers(roomId, false).find((m) => m.bindingId === binding.id)!;
  const adapters = new AdapterRegistry();
  const intake = new MessageIntake(store, adapters, new EnvelopeBuilder(store));
  function reserve() {
    const result = store.transaction(() =>
      intake.reserveMessage({
        roomId,
        mode: 'mention',
        text: 'test',
        responderMemberIds: [member.memberId],
      }),
    );
    assert.ok(result.ok, result.error);
    return result.deliveries![0];
  }
  const { id } = reserve();
  const scheduler = new RoomScheduler(store, adapters);
  function submit() {
    store.updateDeliveryState(id, {
      state: 'submitting',
      nativeRequestId: product === 'antigravity' ? id : 'msg_' + id,
      incrementAttempt: true,
    });
    store.updateDeliveryState(id, { state: product === 'antigravity' ? 'queued_not_woken' : 'accepted' });
  }
  function close() {
    scheduler.review(roomId, id, false);
    scheduler.detach();
    assert.equal(store.getDelivery(id)?.reasonCode, 'owner_closed');
  }
  t.after(() => {
    scheduler.detach();
    if (store.db.isOpen) store.db.close();
  });
  return { store, adapters, scheduler, roomId, binding, id, reserve, submit, close };
}

function held(store: RoomStore) {
  return !!store.db.prepare('SELECT 1 FROM closed_turns').get();
}

test('Closing an unsent delivery, an unclaimed sidecar notice or a worker does not retain an async slot', async (t) => {
  for (const product of ['opencode', 'antigravity', 'codex'] as const) {
    const f = fixture(t, product);
    if (product !== 'opencode') f.submit();
    f.close();
    assert.equal(held(f.store), false);
    assert.equal(await pollClosedTurns(f.store, f.adapters), false);
  }
});

test('OpenCode closure survives restart, blocks the queue through offline, inbox and running, then releases once without publishing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-closed-'));
  const path = join(dir, 'room.db');
  const f = fixture(t, 'opencode', path);
  f.submit();
  f.close();
  const waiting = f.reserve();
  assert.equal(waitForSession(f.store, waiting), true);
  f.store.db.close();
  const store = new RoomStore(openDatabase(path));
  t.after(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(store.getDelivery(f.id)?.awaitingNativeExit, 'host');
  const key = 'msg_' + f.id;
  let mode = 'offline';
  const history: unknown[] = [{ type: 'user', id: key }];
  const address = await host(t, (req, res) => {
    if (req.method !== 'GET' || mode === 'offline') return res.writeHead(503).end();
    if (req.url?.endsWith('/inbox')) return res.end(JSON.stringify(mode === 'inbox' ? [{ id: key }] : []));
    res.end(JSON.stringify({ data: history }));
  });
  const adapters = new AdapterRegistry();
  adapters.opencode.configure('http://' + address);
  const poll = () => pollClosedTurns(store, adapters);
  for (mode of ['offline', 'inbox', 'running']) {
    assert.equal(await poll(), true);
    assert.ok(held(store));
    assert.deepEqual(claimSessionWaiters(store), []);
  }
  history.unshift({
    type: 'assistant',
    finish: 'stop',
    time: { completed: 1 },
    content: [{ type: 'text', text: 'late' }],
  });
  await poll();
  assert.ok(held(store));
  history.unshift({ type: 'idle', outcome: 'succeeded' });
  await Promise.all([poll(), poll()]);
  assert.equal(await poll(), false);
  assert.equal(store.listEvents(f.roomId).filter((e) => e.eventType === 'delivery.reviewed').length, 1);
  assert.equal(store.getDelivery(f.id)?.reasonCode, 'owner_closed');
  assert.equal(store.getDelivery(f.id)?.awaitingNativeExit, undefined);
  assert.equal(store.getLatestSeq(f.roomId), 2);
  assert.deepEqual(
    claimSessionWaiters(store).map((d) => d?.id),
    [waiting.id],
  );
});

test('OpenCode empty success releases the slot only for the matching request', async (t) => {
  const f = fixture(t, 'opencode');
  f.submit();
  f.close();
  const request = { type: 'user', id: 'msg_' + f.id };
  const idle = { type: 'idle', outcome: 'succeeded' };
  let data = [idle, { type: 'user', id: 'unrelated' }, request];
  const address = await host(t, (req, res) => {
    res.end(JSON.stringify(req.url?.endsWith('/inbox') ? [] : { data }));
  });
  f.adapters.opencode.configure('http://' + address);
  await pollClosedTurns(f.store, f.adapters);
  assert.ok(held(f.store));
  data = [idle, request];
  const result = await f.adapters.opencode.reconcile(f.binding, f.id, request.id);
  assert.equal(result.state, 'ambiguous');
  assert.equal(result.hostIdle, true);
  await pollClosedTurns(f.store, f.adapters);
  assert.equal(held(f.store), false);
  assert.equal(f.store.getLatestSeq(f.roomId), 1);
});

test('OpenCode merged inputs retain the slot until the linked supplement finishes', async (t) => {
  const f = fixture(t, 'opencode');
  f.submit();
  const supplement = f.reserve();
  f.store.db
    .prepare('INSERT INTO delivery_supplements(delivery_id,parent_id) VALUES (?,?)')
    .run(supplement.id, f.id);
  f.store.updateDeliveryState(supplement.id, {
    state: 'accepted',
    nativeRequestId: 'msg_' + supplement.id,
    incrementAttempt: true,
  });
  f.close();
  const data: unknown[] = [supplement.id, f.id].map((id) => ({ type: 'user', id: 'msg_' + id }));
  const address = await host(t, (req, res) => {
    res.end(JSON.stringify(req.url?.endsWith('/inbox') ? [] : { data }));
  });
  f.adapters.opencode.configure('http://' + address);
  await pollClosedTurns(f.store, f.adapters);
  assert.ok(held(f.store));
  data.unshift({ type: 'idle', outcome: 'interrupted' });
  await pollClosedTurns(f.store, f.adapters);
  assert.equal(held(f.store), false);
  assert.equal(f.store.getDelivery(supplement.id)?.state, 'accepted');
});

test('Antigravity requires the exact sidecar turn, idle conversation and finished background steps', async (t) => {
  const f = fixture(t, 'antigravity');
  f.submit();
  const claim = f.store.claimSidecar()!;
  assert.ok(f.store.acknowledgeSidecar(f.id, claim.receipt, true, 0));
  f.close();
  const metadata = (stepIndex: number) => ({
    executionId: 'exec',
    sourceTrajectoryStepInfo: { cascadeId: 'session', trajectoryId: 'traj', stepIndex },
  });
  const firstStep = { metadata: metadata(0), userInput: { userResponse: 'old notice' } };
  const step = { metadata: metadata(1), status: 'CORTEX_STEP_STATUS_DONE' };
  const conversation = { id: 'session', state: { runState: 'RUN_STATE_IDLE' } };
  const methods: Record<string, unknown> = {
    GetConversation: conversation,
    GetConversationMetadata: {
      trajectoryId: 'traj',
      numSteps: 2,
      metadata: { rootConversationId: 'session' },
    },
    GetTrajectoryTurns: { turns: [{ firstStep }] },
    GetCascadeTrajectorySteps: { steps: [step] },
  };
  let extra = false;
  const address = await host(t, async (req, res) => {
    const method = req.url!.split('/').pop()!;
    if (extra && method === 'GetTrajectoryTurns') {
      let body = '';
      for await (const part of req) body += part;
      if (JSON.parse(body).stepIndices[0] === 2) {
        res.end(
          JSON.stringify({
            turns: [
              {
                startStepIndex: 2,
                firstStep: { metadata: metadata(2), userInput: { userResponse: 'next' } },
              },
            ],
          }),
        );
        return;
      }
    }
    res.end(JSON.stringify(methods[method]));
  });
  const adapters = new AdapterRegistry({ address, csrf: 'test' });
  const poll = () => pollClosedTurns(f.store, adapters);
  assert.equal(await poll(), true);
  assert.ok(held(f.store));
  firstStep.userInput.userResponse = `[Agent Chat] deliveryId=${f.id} bindingId=${f.binding.id} nativeSessionId=session. Call room_read then room_reply with the returned challenge.`;
  conversation.state.runState = 'RUN_STATE_RUNNING';
  await poll();
  assert.ok(held(f.store));
  conversation.state.runState = 'RUN_STATE_IDLE';
  step.status = 'CORTEX_STEP_STATUS_WAITING';
  await poll();
  assert.ok(held(f.store));
  step.status = 'CORTEX_STEP_STATUS_DONE';
  step.metadata.sourceTrajectoryStepInfo.trajectoryId = 'other';
  await poll();
  assert.ok(held(f.store));
  step.metadata.sourceTrajectoryStepInfo.trajectoryId = 'traj';
  extra = true;
  Object.assign(methods.GetConversationMetadata as object, { numSteps: 3 });
  methods.GetCascadeTrajectorySteps = {
    steps: [step, { metadata: metadata(2), userInput: { userResponse: 'next' } }],
  };
  await poll();
  assert.equal(held(f.store), false);
  assert.equal(f.store.getLatestSeq(f.roomId), 1);
});

test('A concurrent manual release wins without a second notification', async (t) => {
  const f = fixture(t, 'opencode');
  f.submit();
  f.close();
  const d = f.store.getDelivery(f.id)!;
  f.adapters.opencode.reconcile = async () => {
    f.scheduler.releaseClosedTurn(f.roomId, f.id, d);
    return { state: 'failed' };
  };
  await pollClosedTurns(f.store, f.adapters);
  assert.equal(held(f.store), false);
  assert.equal(f.store.listEvents(f.roomId).filter((e) => e.eventType === 'delivery.reviewed').length, 1);
  assert.throws(() => f.scheduler.releaseClosedTurn(f.roomId, f.id, d), RangeError);
});

import { createHash } from 'node:crypto';
import type { InteractionAnswer, InteractionRequest } from '@agent-chat/shared';
import { ensureInteraction, expireMissing } from '../interactions.ts';
import type { RoomStore } from '../store.ts';
import type { ConversationService } from './antigravity-host.ts';
import { antigravityCall } from './antigravity-projects.ts';
import { elicitationForm } from './elicitation.ts';
import { approvalRequest, approved } from './native-approval.ts';

type Json = Record<string, unknown>;
type Form = {
  request: InteractionRequest;
  encode?: (answer: InteractionAnswer) => Json;
};
type Step = {
  type: string;
  status: string;
  metadata?: {
    createdAt?: string;
    executionId?: string;
    sourceTrajectoryStepInfo?: { trajectoryId: string; cascadeId: string; stepIndex?: number };
    toolCall?: { id?: string; name?: string; argumentsJson?: string };
  };
  userInput?: { userResponse?: string };
  systemMessage?: { agentMessage?: { content?: string } };
  requestedInteraction?: Record<string, Json>;
  generic?: { args?: Json };
  runCommand?: { cwd?: string; proposedCommandLine?: string; commandLine?: string };
  openBrowserUrl?: { url?: string };
  readUrlContent?: { url?: string };
};
type Ticket = { id: string; binding: string; conversation: string; claim: string; epoch: number };
type Cursor = { trajectoryId: string; execution: string; offset: number };
const prefix = 'antigravity:';
const once = 'PERMISSION_SCOPE_ONCE';
const verbosity = 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI';

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}
function external(question = '请在 Antigravity 原会话处理此请求。'): Form {
  return { request: { kind: 'external', questions: [{ id: 'external', question }], canSkip: false } };
}

function ask(spec: Json): Form | undefined {
  if (!Array.isArray(spec.questions) || !spec.questions.length) return;
  const entries: { question: string; options: { id: string; text: string }[]; isMultiSelect: boolean }[] = [];
  for (const q of spec.questions) {
    if (!text(q?.question) || !Array.isArray(q.options ?? [])) return;
    const options: { id: string; text: string }[] = [];
    for (const o of q.options ?? []) {
      if (
        !text(o?.id) ||
        !text(o.text) ||
        options.some((option) => option.id === o.id || option.text === o.text)
      )
        return;
      options.push({ id: o.id, text: o.text });
    }
    entries.push({ question: q.question, options, isMultiSelect: q.isMultiSelect === true });
  }
  return {
    request: {
      kind: 'question',
      canSkip: true,
      questions: entries.map((q, i) => ({
        id: String(i),
        question: q.question,
        multiple: q.isMultiSelect,
        allowText: true,
        options: q.options.map((o) => ({ label: o.text })),
      })),
    },
    encode: (answer) => ({
      askQuestion: answer.skip
        ? { cancelled: true }
        : {
            responses: entries.map((q, i) => {
              const values = answer.answers[String(i)];
              return {
                ...q,
                selectedOptionIds: q.options.filter((o) => values.includes(o.text)).map((o) => o.id),
                writeInResponse: values.find((v) => !q.options.some((o) => o.text === v)),
              };
            }),
          },
    }),
  };
}

function form(step: Step): Form | undefined {
  const request = step.requestedInteraction!;
  if (Object.keys(request).length !== 1) return;
  const [kind, spec] = Object.entries(request)[0];
  if (!spec || typeof spec !== 'object') return;
  if (kind === 'askQuestion') return ask(spec);
  if (kind === 'elicitation') {
    if (
      spec.url ||
      (spec.mode && spec.mode !== 'form') ||
      !text(spec.requestedSchemaJson) ||
      !text(spec.serverName)
    )
      return;
    let schema;
    try {
      schema = JSON.parse(spec.requestedSchemaJson);
    } catch {
      return;
    }
    const f = elicitationForm(spec.serverName, text(spec.message) ? spec.message : '', schema);
    if (!f) return;
    return {
      request: f.request,
      encode: (answer) => {
        const content = f.content(answer);
        return {
          elicitation:
            content === null
              ? { action: answer.skip ? 'cancel' : 'decline' }
              : { action: 'accept', contentJson: JSON.stringify(content) },
        };
      },
    };
  }
  if (kind === 'permission') {
    const resource = spec.resource as Json;
    const scopes = spec.approvalScopeFilter;
    if (
      !text(resource?.action) ||
      !text(resource.target) ||
      spec.onceCoversTask ||
      (scopes != null && (!Array.isArray(scopes) || (scopes.length && !scopes.includes(once))))
    )
      return;
    const details = [resource.action, resource.target, spec.reason, spec.actionDescription, spec.shellName]
      .filter(text)
      .join('\n');
    return {
      request: approvalRequest('Antigravity 请求授权', details),
      encode: (answer) => ({ permission: { allow: approved(answer), scope: once } }),
    };
  }
  if (kind === 'filePermission') {
    const uri = spec.absolutePathUri;
    if (!text(uri)) return;
    return {
      request: approvalRequest(spec.isDirectory ? '访问目录' : '访问文件', uri),
      encode: (answer) => ({
        filePermission: { allow: approved(answer), scope: once, absolutePathUri: uri },
      }),
    };
  }
  if (kind === 'runCommand') {
    const command = step.runCommand;
    const proposed = command?.proposedCommandLine || command?.commandLine;
    if (!text(proposed) || (command?.commandLine && command.commandLine !== proposed)) return;
    return {
      request: approvalRequest('执行命令', [command?.cwd, proposed].filter(text).join('\n')),
      encode: (answer) => ({
        runCommand: {
          confirm: approved(answer),
          proposedCommandLine: proposed,
          submittedCommandLine: proposed,
        },
      }),
    };
  }
  if (kind === 'openBrowserUrl' || kind === 'readUrlContent') {
    const url = step[kind]?.url;
    if (!text(url)) return;
    return {
      request: approvalRequest(kind === 'openBrowserUrl' ? '打开网址' : '读取网址内容', url),
      encode: (answer) => ({ [kind]: { confirm: approved(answer) } }),
    };
  }
  // Never turn an underspecified confirmation, a login, or a UI-dependent
  // action (such as clicking coordinates) into an unqualified Allow button.
  if (kind === 'mcp' || kind === 'approvalInteraction') {
    const name = step.metadata?.toolCall?.name;
    const args = step.generic?.args;
    if (!text(name) || !args || typeof args !== 'object') return;
    const details = JSON.stringify(args, null, 2);
    if (/challenge|password|authorization|bearer |access[_-]?token|api[_-]?key|secret/i.test(details)) return;
    return {
      request: approvalRequest(name, details),
      encode: (answer) => ({ [kind]: { confirm: approved(answer) } }),
    };
  }
}

function belongs(step: Step, conversation: string, trajectoryId: string, index: number) {
  const source = step.metadata?.sourceTrajectoryStepInfo;
  return (
    source?.cascadeId === conversation &&
    source.trajectoryId === trajectoryId &&
    (source.stepIndex ?? 0) === index
  );
}

// Local Antigravity 2.43.1 distinguishes conversationId (the cascade) and
// trajectoryId (a revision). Anchor all visible prompts to the matching turn's
// exact sidecar notice, not to a window title or the latest running command.
async function readTurn(host: ConversationService, ticket: Ticket, cursors?: Map<string, Cursor>) {
  const signal = AbortSignal.timeout(4200);
  const { conversation: conversationId } = ticket;
  const { trajectoryId, numSteps, metadata } = await antigravityCall<{
    trajectoryId: string;
    numSteps: number;
    metadata?: { rootConversationId: string; parentConversationId?: string };
  }>(host, 'GetConversationMetadata', { conversationId }, signal);
  if (
    !text(trajectoryId) ||
    !Number.isSafeInteger(numSteps) ||
    numSteps < 2 ||
    metadata?.rootConversationId !== conversationId ||
    metadata.parentConversationId
  )
    return;
  const params = { cascadeId: conversationId, trajectoryVerbosity: verbosity };
  // A supplemental notice or a manual follow-up can own the tail.
  // Each verified boundary excludes the newer turn from the step page.
  let end = numSteps;
  const expected = `[Agent Chat] deliveryId=${ticket.id} bindingId=${ticket.binding} nativeSessionId=${conversationId}. Call room_read then room_reply with the returned challenge.`;
  let startStepIndex: number, execution: string;
  while (true) {
    const { turns } = await antigravityCall<{ turns?: { startStepIndex?: number; firstStep: Step }[] }>(
      host,
      'GetTrajectoryTurns',
      { ...params, stepIndices: [end - 1] },
      signal,
    );
    if (turns?.length !== 1) return;
    const { firstStep } = turns[0];
    startStepIndex = turns[0].startStepIndex ?? 0;
    if (
      !firstStep ||
      !Number.isSafeInteger(startStepIndex) ||
      startStepIndex < 0 ||
      startStepIndex >= end ||
      !belongs(firstStep, conversationId, trajectoryId, startStepIndex) ||
      (firstStep.metadata?.createdAt && Date.parse(firstStep.metadata.createdAt) < Date.parse(ticket.claim))
    )
      return;
    if ((firstStep.userInput?.userResponse ?? firstStep.systemMessage?.agentMessage?.content) === expected) {
      const id = firstStep.metadata?.executionId;
      if (!text(id) || startStepIndex + 1 >= end) return;
      execution = id;
      break;
    }
    if (!startStepIndex) return;
    end = startStepIndex;
  }
  // Read this turn once on startup, then only the uncompleted suffix. A
  // waiting question may be much older than the most recent background step.
  const previous = cursors?.get(ticket.id);
  const stepOffset =
    previous?.trajectoryId === trajectoryId &&
    previous.execution === execution &&
    previous.offset > startStepIndex &&
    previous.offset < end
      ? previous.offset
      : startStepIndex + 1;
  const { steps: page } = await antigravityCall<{ steps: Step[] }>(
    host,
    'GetCascadeTrajectorySteps',
    { ...params, stepOffset, disableRehydration: true },
    signal,
  );
  // A concurrent append invalidates the page. Keep outstanding requests
  // until another poll can identify their owner.
  if (!Array.isArray(page) || page.length !== numSteps - stepOffset)
    throw Error('Antigravity 会话步骤已变化');
  const steps = page.slice(0, end - stepOffset);
  if (steps.some((s, i) => s.userInput || !belongs(s, conversationId, trajectoryId, stepOffset + i))) return;
  const firstOpen = steps.findIndex(
    (s) =>
      !['CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_CANCELED', 'CORTEX_STEP_STATUS_ERROR'].includes(
        s.status,
      ),
  );
  cursors?.set(ticket.id, {
    trajectoryId,
    execution,
    offset: firstOpen < 0 ? end - 1 : stepOffset + firstOpen,
  });
  return { steps, firstOpen, stepOffset, conversationId, trajectoryId, execution };
}

// An idle input box alone cannot prove the notice reached the host or that
// its background steps finished. A closed turn never receives interactions.
export async function antigravityNoticeFinished(host: ConversationService, ticket: Ticket) {
  const turn = await readTurn(host, ticket);
  return !!turn && turn.firstOpen < 0;
}

async function inspect(host: ConversationService, ticket: Ticket, cursors: Map<string, Cursor>) {
  const turn = await readTurn(host, ticket, cursors);
  if (!turn) return;
  const { steps, stepOffset, conversationId, trajectoryId, execution } = turn;
  return steps.flatMap((s, i) => {
    const stepIndex = stepOffset + i;
    if (
      !s.requestedInteraction ||
      !['CORTEX_STEP_STATUS_WAITING', 'CORTEX_STEP_STATUS_RUNNING', 'CORTEX_STEP_STATUS_PENDING'].includes(
        s.status,
      ) ||
      !belongs(s, conversationId, trajectoryId, stepIndex) ||
      s.metadata?.executionId !== execution
    )
      return [];
    const { request, encode } = form(s) ?? external();
    const signature = createHash('sha256')
      .update(
        JSON.stringify([
          trajectoryId,
          stepIndex,
          execution,
          s.metadata.toolCall?.id,
          s.requestedInteraction,
          request,
        ]),
      )
      .digest('hex');
    return [{ key: prefix + signature, request, encode, trajectoryId, stepIndex }];
  });
}

function current(store: RoomStore, ticket: Ticket) {
  if (!store.db.isOpen) return false;
  const d = store.getDelivery(ticket.id);
  const b = d && store.getBinding(d.bindingId);
  const m = d && store.getMember(d.targetMemberId);
  return (
    d?.state === 'accepted' &&
    d.bindingId === ticket.binding &&
    d.bindingEpoch === ticket.epoch &&
    d.nativeRequestId === ticket.id &&
    b?.status === 'active' &&
    b.nativeSessionId === ticket.conversation &&
    b.bindingEpoch === ticket.epoch &&
    !b.isDemo &&
    m?.bindingId === ticket.binding &&
    !m.leftAt &&
    !m.paused &&
    store.getRoom(d.roomId)?.status === 'active' &&
    store.getConnectorConfig('antigravity')?.enabled !== false &&
    !!store.db
      .prepare('SELECT 1 FROM sidecar_claims WHERE delivery_id=? AND claimed_at=?')
      .get(ticket.id, ticket.claim)
  );
}

async function sync(
  store: RoomStore,
  host: ConversationService,
  ticket: Ticket,
  cursors: Map<string, Cursor>,
) {
  const pending = await inspect(host, ticket, cursors);
  if (!pending) return;
  if (!current(store, ticket)) return;
  const keys = pending.map((item) => item.key);
  const delivered = store.db.prepare(
    "SELECT 1 FROM interactions WHERE delivery_id=? AND native_key=? AND answer_json='null'",
  );
  for (const { key, request, encode, trajectoryId, stepIndex } of pending) {
    if (delivered.get(ticket.id, key)) {
      // A disconnected POST might already have taken effect. Never replay it.
      // Only surface a fallback if a fresh read still finds this exact prompt.
      keys.push(key + ':verify');
      ensureInteraction(
        store,
        ticket.id,
        key + ':verify',
        external('已尝试回传答案，请在 Antigravity 原会话核对。').request,
      );
      continue;
    }
    const answer = ensureInteraction(store, ticket.id, key, request);
    if (!answer || !encode) continue;
    const interaction = { trajectoryId, stepIndex, ...encode(answer) };
    // Atomic one-shot claim across restarts and concurrent service instances.
    // SQL NULL is unanswered; JSON null is consumed and retains no answer text.
    if (
      !store.db
        .prepare(
          `UPDATE interactions SET answer_json='null' WHERE delivery_id=? AND native_key=?
        AND answer_json IS NOT NULL AND answer_json<>'null' AND request_json=?`,
        )
        .run(ticket.id, key, JSON.stringify(request)).changes
    )
      continue;
    await antigravityCall(
      host,
      'HandleCascadeUserInteraction',
      { cascadeId: ticket.conversation, interaction },
      AbortSignal.timeout(3500),
    );
    // A response may change other waiting steps. Read them afresh next time.
    break;
  }
  if (current(store, ticket)) expireMissing(store, ticket.id, prefix, keys);
}

const active = new WeakSet<RoomStore>();
const positions = new WeakMap<RoomStore, Map<string, Cursor>>();
export async function pollAntigravityQuestions(
  store: RoomStore,
  service: () => Promise<ConversationService | null>,
) {
  if (!store.db.isOpen || store.getConnectorConfig('antigravity')?.enabled === false) return false;
  if (active.has(store)) return true;
  const rows = store.db
    .prepare(
      `SELECT d.id,d.binding_id AS binding,d.binding_epoch AS epoch,b.native_session_id AS conversation,c.claimed_at AS claim
    FROM deliveries d JOIN sidecar_claims c ON c.delivery_id=d.id JOIN bindings b ON b.id=d.binding_id
    JOIN rooms r ON r.id=d.room_id JOIN members m ON m.member_id=d.target_member_id
    WHERE d.state='accepted' AND d.native_request_id=d.id AND b.product='antigravity' AND b.is_demo=0
    AND b.status='active' AND b.binding_epoch=d.binding_epoch AND r.mode='live' AND r.status='active'
    AND m.left_at IS NULL AND m.paused=0 AND m.binding_id=b.id`,
    )
    .all() as Ticket[];
  if (!rows.length) {
    positions.delete(store);
    return false;
  }
  active.add(store);
  try {
    const host = await service();
    if (!store.db.isOpen) return false;
    if (!host) return true;
    const previous = positions.get(store);
    const cursors = new Map<string, Cursor>();
    for (const row of rows) {
      const cursor = previous?.get(row.id);
      if (cursor) cursors.set(row.id, cursor);
    }
    positions.set(store, cursors);
    await Promise.allSettled(rows.map((row) => sync(store, host, row, cursors)));
    return true;
  } finally {
    active.delete(store);
  }
}

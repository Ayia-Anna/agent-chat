import { fileURLToPath } from 'node:url';
import { isSameWorkspacePath, normalizeWorkspacePath } from '@agent-chat/shared';
import { codexOutputs, type NativeItem } from '../outputs.ts';
import { openDiscovery } from './process.ts';
import { CodexQuestions } from './codex-questions.ts';
import type { SubmitDeliveryResult, ReconcileResult } from './types.ts';

export type Json = Record<string, unknown>;
export type Turn = {
  id: string;
  status: string;
  completedAt?: number | null;
  items: Array<NativeItem & { type: string; clientId?: string; phase?: string; text?: string }>;
};
export type CodexThread = {
  projectId?: string | null;
  id: string;
  name?: string;
  title?: string;
  preview?: string;
  cwd?: string;
  model?: string;
  reasoningEffort?: string | null;
  originator?: string;
  status?: { type: string; activeFlags?: string[] };
  parentThreadId?: string;
  forkedFromId?: string | null;
  ephemeral?: boolean;
};

export class RpcError extends Error {}

export function codexClient(
  binary: string,
  keepReadOnly = false,
  deliveryId?: string,
  questions?: CodexQuestions,
) {
  // A full turn can echo 8 MiB of submitted images encoded as Base64.
  let completed: { threadId: string; turnId?: string } | undefined;
  let wake: (() => void) | undefined;
  let accountChanged = false;
  const args = keepReadOnly
    ? [fileURLToPath(new URL('./codex-keeper.mjs', import.meta.url)), binary]
    : ['app-server', '--stdio'];
  // An independent stdio server has no connection to the launching desktop's
  // runtime broker. Let the CLI provision its own Windows workspace sandbox.
  const env = { ...process.env };
  delete env.CODEX_WINDOWS_REGISTERED_CORE;
  delete env.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY;
  const pipe = openDiscovery(keepReadOnly ? process.execPath : binary, args, {
    env,
    product: 'codex',
    deliveryId,
    frameLimit: 16 * 1024 * 1024,
    request: questions && ((msg) => questions.handle(msg)),
    observe: (msg) => {
      questions?.observe(msg);
      if (msg.method === 'account/updated') accountChanged = true;
      if (msg.method !== 'turn/completed') return;
      const params = msg.params as { threadId: string; turn?: { id: string } };
      completed = { threadId: params.threadId, turnId: params.turn?.id };
      wake?.();
    },
  });
  function waitForTurn(threadId: string, turnId?: string) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, 1000);
      function done() {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      }
      wake = () => {
        if (completed?.threadId === threadId && (!turnId || completed.turnId === turnId)) {
          completed = undefined;
          done();
        }
      };
      wake();
    });
  }
  let nextId = 0;
  async function call<T>(method: string, params: Json): Promise<T> {
    const id = ++nextId;
    // Account verification can wait for the native client's network refresh.
    // Give it time before submission, without retrying a mutating method.
    const response = pipe.wait(id, method === 'account/read' ? 45000 : 15000);
    pipe.send({ jsonrpc: '2.0', id, method, params });
    const msg = await response;
    if (msg?.error) throw new RpcError(String((msg.error as Json).message));
    if (!msg?.result) throw Error('Codex 进程断开或响应超时');
    return msg.result as T;
  }
  return {
    call,
    waitForTurn,
    close: (graceMs = 0) => {
      questions?.close();
      return pipe.close(graceMs);
    },
    usable: () => !accountChanged && pipe.usable(),
    async initialize() {
      await call('initialize', {
        clientInfo: { name: 'agent_chat', version: '0.2.0' },
        capabilities: { experimentalApi: true },
      });
      pipe.send({ jsonrpc: '2.0', method: 'initialized' });
    },
  };
}
export type Client = ReturnType<typeof codexClient>;

async function accountThreads(client: Pick<Client, 'call'>, target?: string) {
  const threads = new Map<string, CodexThread>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.call<{ data: CodexThread[]; nextCursor?: string }>('thread/list', {
      cursor,
      limit: 100,
      currentAccountOnly: true,
      archived: false,
      modelProviders: [],
      includedThreadIds: target ? [target] : undefined,
    });
    for (const t of page.data) if (t.id && !t.ephemeral && !t.parentThreadId) threads.set(t.id, t);
    if (target && threads.has(target)) break;
    cursor = page.nextCursor;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  } while (true);
  return threads;
}

export async function currentThread(client: Pick<Client, 'call'>, threadId: string, projectPath?: string) {
  const thread = (await accountThreads(client, threadId)).get(threadId);
  return (
    !!thread &&
    (!projectPath ||
      (!!thread.cwd &&
        isSameWorkspacePath(normalizeWorkspacePath(thread.cwd), normalizeWorkspacePath(projectPath))))
  );
}

export async function listCodexThreads(client: Pick<Client, 'call'>) {
  return Array.from((await accountThreads(client)).values());
}

// An independent reader sees an open desktop rollout as "interrupted" until
// the owning process persists its end marker, even after the last text item.
export function stillOpen(turn: Turn) {
  return turn.status === 'inProgress' || (turn.status === 'interrupted' && turn.completedAt == null);
}

// Only the exact client message may own this answer. Never publish a transcript tail.
export function matchCodexTurn(
  turns: Turn[],
  clientId: string,
  expectedTurn?: string,
  supplements: string[] = [],
): SubmitDeliveryResult {
  const matches = turns.filter((t) =>
    t.items.some((i) => i.type === 'userMessage' && i.clientId === clientId),
  );
  if (!matches.length) return { state: 'running' };
  const turn = matches[0];
  if (
    matches.length !== 1 ||
    (expectedTurn && expectedTurn !== turn.id) ||
    turn.items.filter(
      (i) => i.type === 'userMessage' && !supplements.some((id) => i.clientId === 'agent-chat-' + id),
    ).length !== 1
  ) {
    return { state: 'ambiguous', errorText: '同轮包含其他输入或轮次不匹配，请核对原对话' };
  }
  const nativeTurnId = turn.id;
  if (stillOpen(turn)) return { state: 'running', nativeTurnId };
  if (turn.status !== 'completed')
    return { state: 'failed', nativeTurnId, errorText: 'Codex 轮次已中断或失败' };
  const finals = turn.items.filter((i) => i.type === 'agentMessage' && i.phase === 'final_answer');
  const text = finals[0]?.text?.trim();
  if (!finals.length && turn.items.some((i) => i.type === 'imageGeneration' && i.status === 'completed'))
    return { state: 'candidate', nativeTurnId, immediateReplyText: '' };
  if (finals.length !== 1 || !text || text.length > 64000) {
    return { state: 'ambiguous', nativeTurnId, errorText: '没有唯一且完整的 Codex 最终回答' };
  }
  return { state: 'candidate', nativeTurnId, immediateReplyText: text };
}

export function turnPage(
  client: Pick<Client, 'call'>,
  threadId: string,
  limit: number,
  itemsView: string,
  cursor?: string,
) {
  return client.call<{ data: Turn[]; nextCursor?: string }>('thread/turns/list', {
    threadId,
    limit,
    itemsView,
    sortDirection: 'desc',
    cursor,
  });
}

export async function collectCodexTurn(
  client: Pick<Client, 'call'>,
  threadId: string,
  id: string,
  turnId?: string,
  nativeOutput = false,
  supplements: string[] = [],
) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  let page = await turnPage(client, threadId, 5, 'summary');
  // A recovery may be many turns behind. An owned, active turn is always recent.
  while (
    !turnId &&
    page.nextCursor &&
    !page.data.some((t) => t.items.some((i) => i.type === 'userMessage' && i.clientId === id))
  ) {
    cursor = page.nextCursor;
    if (seen.has(cursor)) return { state: 'unknown_submit' } as SubmitDeliveryResult;
    seen.add(cursor);
    page = await turnPage(client, threadId, 5, 'summary', cursor);
  }
  const result = matchCodexTurn(page.data, id, turnId, supplements);
  if (result.state !== 'candidate') return result;
  // Summary text can be truncated. Hydrate only the current matching page.
  const count = page.data.findIndex((t) => t.id === result.nativeTurnId) + 1;
  const full = (await turnPage(client, threadId, count, 'full', cursor)).data;
  // Desktop may serialize a user-facing progress notification as an extra
  // final_answer with a call_* ID. Only discard these when the summary's
  // unique message is present in the full turn with the exact same ID.
  const summaryId = page.data[count - 1].items.find(
    (i) => i.type === 'agentMessage' && i.phase === 'final_answer',
  )?.id;
  const hydrated = full.find((t) => t.id === result.nativeTurnId);
  if (
    summaryId?.startsWith('msg_') &&
    hydrated?.items.some((i) => i.type === 'agentMessage' && i.phase === 'final_answer' && i.id === summaryId)
  ) {
    hydrated.items = hydrated.items.filter(
      (i) => !(i.type === 'agentMessage' && i.phase === 'final_answer' && i.id?.startsWith('call_')),
    );
  }
  const exact = matchCodexTurn(full, id, result.nativeTurnId!, supplements);
  if (exact.state !== 'candidate') return exact;
  const item = full.find((t) => t.id === exact.nativeTurnId)!;
  // Without the native permission, accept only explicit ac-file attachments.
  const { body, uploads } = await codexOutputs(
    nativeOutput ? item.items : [],
    exact.immediateReplyText ?? '',
    async (itemId) => {
      const image = await client.call<{ result: string }>('thread/images/read', {
        threadId,
        turnId: item.id,
        itemId,
        index: 0,
      });
      return image.result;
    },
    nativeOutput,
  );
  return { ...exact, immediateReplyText: body, uploads };
}

export async function recoverCodex(
  client: Pick<Client, 'call'>,
  threadId: string,
  id: string,
  nativeOutput = false,
  supplements: string[] = [],
): Promise<ReconcileResult> {
  if (!(await currentThread(client, threadId))) return { state: 'unknown_submit' };
  const result = await collectCodexTurn(client, threadId, id, undefined, nativeOutput, supplements);
  return {
    state: result.state,
    replyText: result.immediateReplyText,
    uploads: result.uploads,
    errorText: result.errorText,
    nativeTurnId: result.nativeTurnId,
  };
}

// A desktop user can answer in the other window. Withdraw our copy if
// the turn changes while the form is on screen, even across a UI restart.

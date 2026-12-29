import { fileURLToPath } from 'node:url';
import { isSameWorkspacePath, normalizeWorkspacePath } from '@agent-chat/shared';
import { codexOutputs, type NativeItem } from '../outputs.ts';
import { openDiscovery } from './process.ts';
import { CodexQuestions } from './codex-questions.ts';
import { checkCodexProject, codexAccountKey } from './codex-projects.ts';
import { folderSetKey } from '../project-folders.ts';
import { linkCodexSidebar } from './codex-sidebar.ts';
import { desktopHasProjectWrite } from './codex-desktop.ts';
import type { SubmitDeliveryInput, SubmitDeliveryResult, ReconcileResult } from './types.ts';

type Json = Record<string, unknown>;
type Turn = {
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

class RpcError extends Error {}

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
type Client = ReturnType<typeof codexClient>;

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
function stillOpen(turn: Turn) {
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

function turnPage(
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
async function waitDesktopAnswer(
  questions: CodexQuestions,
  turnId: string,
  tail: () => Promise<Turn | undefined>,
) {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const check = async () => {
    if (ctl.signal.aborted) return;
    try {
      const latest = await tail();
      if (!latest || (!stillOpen(latest) && latest.status !== 'completed')) ctl.abort();
    } catch {
      /* Recheck on submit. A transient read failure doesn't answer the question. */
    }
    if (!ctl.signal.aborted) timer = setTimeout(check, 3000);
  };
  timer = setTimeout(check, 3000);
  try {
    return await questions.askAsync(turnId, ctl.signal);
  } finally {
    ctl.abort();
    clearTimeout(timer);
  }
}

export class CodexRun {
  private readonly readTimeoutMs?: number;
  constructor(readTimeoutMs?: number) {
    this.readTimeoutMs = readTimeoutMs;
  }
  private stopped = false;
  private client?: Client;
  private ownedTurn?: string;
  private queuedId?: string;
  private threadId = '';
  private started = false;

  async cancel() {
    this.stopped = true;
    const client = this.client;
    if (!this.started) return { cancelled: true, detail: '已取消未发送的任务' };
    if (client) {
      try {
        if (this.ownedTurn) {
          await client.call('turn/interrupt', { threadId: this.threadId, turnId: this.ownedTurn });
          return { cancelled: true, detail: '已请求停止本次轮次' };
        }
        if (this.queuedId) {
          await client.call('thread/queue/delete', {
            threadId: this.threadId,
            queuedSubmissionId: this.queuedId,
          });
          return { cancelled: true, detail: '已撤回队列项' };
        }
      } catch {
        /* Never interrupt a desktop-owned turn. */
      }
    }
    return { cancelled: false, detail: '原窗口可能仍在运行，群内已停止接收' };
  }

  async submit(binary: string, input: SubmitDeliveryInput): Promise<SubmitDeliveryResult> {
    let threadId = (this.threadId = input.binding.nativeSessionId);
    let clientUserMessageId = 'agent-chat-' + input.deliveryId;
    const questions =
      input.interaction &&
      new CodexQuestions(threadId, () => (this.stopped ? undefined : this.ownedTurn), input.interaction);
    const client = (this.client = codexClient(binary, !input.nativeOutput, input.deliveryId, questions));
    const call = client.call;
    // A desktop-owned turn can be observed, but must never become our interrupt target.
    let observedTurn: string | undefined;
    let phase = '连接';
    try {
      await client.initialize();
      phase = '核对原线程';
      const receipt = input.codexProject;
      const listed = await currentThread(client, threadId, input.binding.projectPath);
      if (!listed && !receipt) {
        return { state: 'failed', errorText: '当前账号下找不到对应项目的原始线程，请重新发现，未发送' };
      }
      const { thread } = await call<{ thread: CodexThread }>('thread/read', { threadId });
      if (thread.id !== threadId || thread.parentThreadId || thread.ephemeral) throw Error('Thread mismatch');
      const queue = await call<{ data: unknown[] }>('thread/queue/list', { threadId, limit: 1 });
      const last = (await turnPage(client, threadId, 1, 'notLoaded')).data;
      if (
        receipt &&
        (thread.projectId !== receipt.projectId ||
          !thread.cwd ||
          folderSetKey([thread.cwd]) !== folderSetKey([receipt.roots[0]]) ||
          !(await checkCodexProject(client, receipt)) ||
          (!listed && last.length) ||
          receipt.accountKey !== (await codexAccountKey(client)))
      ) {
        return { state: 'failed', errorText: '无法核对新对话的账号或原生项目，请检查登录和文件夹，未发送' };
      }
      if (queue.data.length || (last[0] && stillOpen(last[0])) || thread.status?.type === 'active') {
        return { state: 'queued_not_woken', deferred: true };
      }
      if (this.stopped) return { state: 'cancelled' };
      phase = '恢复';
      let desktop = false;
      const writable = input.nativeOutput && receipt?.projectId ? receipt.roots : undefined;
      // 'never' rejects native requests (including MCP tool forms) before
      // the client can display them. Keep the read-only path unchanged.
      const approvalPolicy = input.interaction ? 'on-request' : 'never';
      try {
        const resumed = await call<{
          thread: CodexThread;
          sandbox: { type: string };
          runtimeWorkspaceRoots?: string[];
        }>('thread/resume', {
          threadId,
          excludeTurns: true,
          runtimeWorkspaceRoots: receipt?.roots,
          ...(writable
            ? { sandbox: 'workspace-write', approvalPolicy }
            : input.nativeOutput
              ? {}
              : { sandbox: 'read-only', approvalPolicy: 'never' }),
        });
        if (writable && resumed.sandbox?.type !== 'workspaceWrite')
          return { state: 'failed', errorText: 'Codex 未授予项目写入权限，未发送。请检查原生沙箱设置。' };
        if (
          resumed.thread.id !== threadId ||
          resumed.thread.status?.type !== 'idle' ||
          (!input.nativeOutput && resumed.sandbox?.type !== 'readOnly')
        ) {
          return { state: 'failed', errorText: '无法确认原线程状态，未发送' };
        }
        if (
          receipt &&
          (resumed.thread.projectId !== receipt.projectId ||
            !resumed.thread.cwd ||
            folderSetKey([resumed.thread.cwd]) !== folderSetKey([receipt.roots[0]]) ||
            !Array.isArray(resumed.runtimeWorkspaceRoots) ||
            folderSetKey(resumed.runtimeWorkspaceRoots) !== folderSetKey(receipt.roots))
        ) {
          return { state: 'failed', errorText: 'Codex 恢复的项目或工作目录与创建时不一致，未发送' };
        }
      } catch (e) {
        if (!(e instanceof RpcError && /already has an active writer/i.test(e.message))) throw e;
        desktop = true;
      }
      // A desktop queue item cannot set a sandbox. A writable project needs
      // its own verified writer if the source thread already has one.
      let model = input.model;
      let effort = input.effort;
      const modelMismatch =
        (input.model && input.model !== thread.model) ||
        (input.effort && input.effort !== thread.reasoningEffort);
      if (desktop && writable && receipt && (modelMismatch || !desktopHasProjectWrite(threadId, receipt))) {
        if (this.stopped) return { state: 'cancelled' };
        if (input.canPrepare?.() === false) return { state: 'queued_not_woken', deferred: true };
        if (!input.adoptCodexBranch)
          return { state: 'failed', errorText: '无法接续原项目的可写会话，未发送' };
        phase = '创建项目可写分支';
        model ||= thread.model;
        effort ||= thread.reasoningEffort ?? undefined;
        const branch = await call<{
          model: string;
          reasoningEffort?: string;
          thread: CodexThread;
          runtimeWorkspaceRoots: string[];
          sandbox: { type: string };
        }>('thread/fork', {
          threadId,
          cwd: writable[0],
          runtimeWorkspaceRoots: writable,
          excludeTurns: true,
          ephemeral: false,
          sandbox: 'workspace-write',
          approvalPolicy,
          model,
          config: effort ? { model_reasoning_effort: effort } : undefined,
          deferGoalContinuation: true,
        });
        const target = branch.thread;
        if (
          (model && branch.model !== model) ||
          (effort && branch.reasoningEffort !== effort) ||
          !target?.id ||
          target.id === threadId ||
          target.forkedFromId !== threadId ||
          target.ephemeral ||
          target.parentThreadId ||
          target.projectId !== receipt.projectId ||
          !target.cwd ||
          folderSetKey([target.cwd]) !== folderSetKey([writable[0]]) ||
          !Array.isArray(branch.runtimeWorkspaceRoots) ||
          folderSetKey(branch.runtimeWorkspaceRoots) !== folderSetKey(writable) ||
          branch.sandbox?.type !== 'workspaceWrite' ||
          target.status?.type !== 'idle' ||
          (await codexAccountKey(client)) !== receipt.accountKey ||
          !(await checkCodexProject(client, receipt))
        )
          return { state: 'failed', errorText: '未能核实 Codex 分支的项目、来源或写入权限，未发送' };
        const title = input.recipientDisplayName.slice(0, 80) + ' · 项目写入';
        await call('thread/name/set', { threadId: target.id, name: title });
        const latest = (await turnPage(client, threadId, 1, 'notLoaded')).data;
        if (
          (await call<{ data: unknown[] }>('thread/queue/list', { threadId, limit: 1 })).data.length ||
          latest[0]?.id !== last[0]?.id ||
          (latest[0] && stillOpen(latest[0]))
        )
          return { state: 'failed', errorText: '创建分支时原会话有新消息，未发送' };
        if (this.stopped || !input.adoptCodexBranch(target.id, title)) return { state: 'cancelled' };
        threadId = this.threadId = target.id;
        // Legacy sidebar metadata is best-effort. The authoritative project was verified above.
        try {
          linkCodexSidebar(receipt, threadId, writable[0].split(/[\\/]/).pop() || title);
        } catch {
          /* A locked desktop index must not drop a verified new binding. */
        }
        questions?.setThread(threadId);
        desktop = false;
      }
      if (this.stopped) return { state: 'cancelled' };
      const text = input.envelopeText;
      const images = (input.files ?? []).map((f) => ({ type: 'image', url: f.uri }));
      const params = {
        threadId,
        clientUserMessageId,
        input: [{ type: 'text', text, text_elements: [] }, ...images],
      };
      const start = (payload: typeof params) =>
        call<{ turn: Turn }>('turn/start', {
          ...payload,
          model,
          effort,
          ...(writable
            ? {
                approvalPolicy,
                sandboxPolicy: {
                  type: 'workspaceWrite',
                  writableRoots: writable,
                  networkAccess: false,
                  excludeTmpdirEnvVar: true,
                  excludeSlashTmp: true,
                },
              }
            : input.nativeOutput
              ? {}
              : { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } }),
        });

      if (desktop && modelMismatch) {
        return {
          state: 'failed',
          errorText: '桌面正持有该对话，无法覆盖模型。请选择跟随原会话或先在 Codex 中切换。',
        };
      }
      if (input.canSubmit?.() === false) return { state: 'queued_not_woken', deferred: true };
      phase = '提交';
      this.started = true;
      const enqueue = async (payload: typeof params) => {
        const { queuedSubmission: q } = await call<{
          queuedSubmission: { id: string; clientUserMessageId: string };
        }>('thread/queue/add', payload);
        if (!q.id || q.clientUserMessageId !== clientUserMessageId) throw Error('Missing queue receipt');
        this.queuedId = q.id;
      };
      if (desktop) await enqueue(params);
      else {
        const r = await start(params);
        if (!r.turn.id) throw Error('Missing turn receipt');
        this.ownedTurn = r.turn.id;
      }
      if (this.stopped) {
        await this.cancel();
        return { state: 'cancelled' };
      }
      input.onRunning?.(this.ownedTurn);
      phase = '回读';
      const supplements: string[] = [];
      let canSteer = true;
      let nextFlagRead = 0;
      let external: 'approval' | 'question' | undefined;
      let nextPromptRead = 0;
      const desktopQuestions =
        desktop && input.interaction
          ? new CodexQuestions(threadId, () => (this.stopped ? undefined : observedTurn), input.interaction)
          : undefined;
      let deadline = Date.now() + (this.readTimeoutMs ?? (this.ownedTurn ? Infinity : 90000));
      do {
        await client.waitForTurn(threadId, this.ownedTurn);
        if (this.stopped) return { state: 'cancelled' };
        const extra = this.ownedTurn && canSteer ? input.takeSupplement?.() : undefined;
        if (extra) {
          try {
            await call('turn/steer', {
              threadId,
              expectedTurnId: this.ownedTurn,
              clientUserMessageId: 'agent-chat-' + extra.id,
              input: [{ type: 'text', text: extra.text, text_elements: [] }],
            });
            supplements.push(extra.id);
            extra.settle('merged');
          } catch (error) {
            canSteer = false;
            extra.settle(error instanceof RpcError ? 'defer' : 'unknown');
          }
        }
        const result = await collectCodexTurn(
          client,
          threadId,
          clientUserMessageId,
          this.ownedTurn,
          !!input.nativeOutput,
          supplements,
        );
        if (observedTurn && result.nativeTurnId && observedTurn !== result.nativeTurnId)
          return {
            state: 'ambiguous',
            nativeRequestId: clientUserMessageId,
            errorText: 'Codex 原轮次已变化，请核对原会话',
          };
        if (
          desktop &&
          result.nativeTurnId &&
          !observedTurn &&
          ['running', 'candidate', 'ambiguous'].includes(result.state)
        ) {
          observedTurn = result.nativeTurnId;
          input.onRunning?.(observedTurn);
        }
        const oldTurn = this.ownedTurn ?? observedTurn;
        const prompts = desktop ? desktopQuestions : questions;
        if (
          oldTurn &&
          prompts &&
          result.nativeTurnId === oldTurn &&
          ['candidate', 'running', 'ambiguous'].includes(result.state)
        ) {
          const tail = async () => {
            const recent = (await turnPage(client, threadId, 1, 'full')).data[0];
            if (
              recent?.id !== oldTurn ||
              matchCodexTurn([recent], clientUserMessageId, oldTurn, supplements).nativeTurnId !== oldTurn ||
              (await call<{ data: unknown[] }>('thread/queue/list', { threadId, limit: 1 })).data.length
            )
              return;
            return recent;
          };
          // Desktop owns its RPC callbacks. Only structured async questions in
          // this delivery's verified, latest turn can be answered as messages.
          if (
            (desktop && (result.state !== 'running' || Date.now() >= nextPromptRead)) ||
            result.state === 'ambiguous'
          ) {
            nextPromptRead = Date.now() + 3000;
            const last = await tail();
            if (last) for (const item of last.items) prompts.capture(oldTurn, item as Json);
          }
          if (desktop && prompts.hasAsync && external === 'question') {
            input.externalInteraction?.(null);
            external = undefined;
          }
          const answer =
            desktop && prompts.hasAsync
              ? await waitDesktopAnswer(prompts, oldTurn, tail)
              : await prompts.askAsync(oldTurn);
          if (answer && !this.stopped && input.isRunning?.() !== false) {
            let recent = await tail();
            if (!recent)
              return {
                state: 'ambiguous',
                nativeTurnId: oldTurn,
                errorText: '原会话有新输入，未发送答案，请核对原会话',
              };
            const inputText = [{ type: 'text', text: answer, text_elements: [] }];
            if (stillOpen(recent)) {
              const id = input.deliveryId + ':input:' + crypto.randomUUID();
              if (this.stopped || input.recordCodexInput?.(oldTurn, id) === false)
                return {
                  state: 'ambiguous',
                  nativeTurnId: oldTurn,
                  errorText: '当前任务已暂停或结束，未发送答案',
                };
              try {
                await call('turn/steer', {
                  threadId,
                  expectedTurnId: oldTurn,
                  clientUserMessageId: 'agent-chat-' + id,
                  input: inputText,
                });
                supplements.push(id);
                continue;
              } catch (error) {
                // The turn can finish while the owner clicks. Continue only on
                // an explicit rejection and an unchanged completed turn. A
                // transport failure may mean the answer already went through.
                if (!(error instanceof RpcError)) throw error;
                recent = await tail();
                if (
                  !recent ||
                  (recent.status !== 'completed' &&
                    !(
                      desktop &&
                      stillOpen(recent) &&
                      /thread not found|not loaded|active writer/i.test(error.message)
                    ))
                )
                  return {
                    state: 'ambiguous',
                    nativeTurnId: oldTurn,
                    errorText: '原会话未接受答案，请核对当前轮次',
                  };
              }
            }
            // Only the answer goes to a follow-up turn. Journal its unique
            // client id before sending so a restart can reconcile that turn.
            const nextId = 'agent-chat-' + input.deliveryId + ':answer:' + oldTurn;
            if (
              (recent.status !== 'completed' && !(desktop && stillOpen(recent))) ||
              this.stopped ||
              !input.continueCodex?.(oldTurn, nextId)
            )
              return {
                state: 'ambiguous',
                nativeTurnId: oldTurn,
                errorText: '原轮次已结束，未发送答案，请核对原会话',
              };
            clientUserMessageId = nextId;
            if (desktop) {
              observedTurn = undefined;
              this.queuedId = undefined;
              await enqueue({ threadId, clientUserMessageId, input: inputText });
              deadline = Date.now() + (this.readTimeoutMs ?? 90000);
              if (this.stopped) {
                await this.cancel();
                return { state: 'cancelled' };
              }
              continue;
            }
            this.ownedTurn = undefined;
            const next = await start({ threadId, clientUserMessageId, input: inputText });
            if (!next.turn.id) throw Error('Missing continuation turn');
            this.ownedTurn = next.turn.id;
            input.onRunning?.(this.ownedTurn);
            if (this.stopped) {
              await this.cancel();
              return { state: 'cancelled' };
            }
            continue;
          }
        }
        if (result.state !== 'running') return { ...result, nativeRequestId: clientUserMessageId };
        if (desktop && result.nativeTurnId && input.externalInteraction && Date.now() >= nextFlagRead) {
          nextFlagRead = Date.now() + 3000;
          const snapshot = await call<{ thread: CodexThread }>('thread/read', { threadId }).catch(() => null);
          const status = snapshot?.thread?.id === threadId ? snapshot.thread.status : undefined;
          const flags = status?.type === 'active' ? status.activeFlags : undefined;
          if (Array.isArray(flags)) {
            const waiting = flags.includes('waitingOnApproval')
              ? 'approval'
              : flags.includes('waitingOnUserInput')
                ? 'question'
                : undefined;
            if (waiting !== external) input.externalInteraction(waiting ?? null);
            external = waiting;
          }
        }
        // The queue timeout is only for unconfirmed pickup. A slow network or
        // a long task does not expire an exact, still-open desktop turn.
        if (Date.now() >= deadline && (!result.nativeTurnId || this.readTimeoutMs !== undefined)) break;
      } while (true);
      if (this.queuedId && !observedTurn) {
        const queue = await call<{ data: { id: string; clientUserMessageId?: string }[] }>(
          'thread/queue/list',
          { threadId, limit: 100 },
        );
        if (queue.data.some((q) => q.id === this.queuedId && q.clientUserMessageId === clientUserMessageId))
          return {
            state: 'queued_not_woken',
            nativeRequestId: clientUserMessageId,
            errorText: 'Codex 已排队，尚未唤醒。等待原会话恢复，不要重复发送',
          };
      }
      throw Error('Timed out');
    } catch (e) {
      if (this.stopped) return { state: 'cancelled' };
      if (
        !this.started ||
        (phase === '提交' && e instanceof RpcError && /no rollout found for thread id/i.test(e.message))
      ) {
        const missing = e instanceof RpcError && /no rollout found|not found|does not exist/i.test(e.message);
        return {
          state: 'failed',
          errorText: missing
            ? '目标 Codex 线程不存在，未发送'
            : 'Codex ' + phase + '失败，未发送。请检查本机版本和登录状态',
        };
      }
      if (observedTurn || this.ownedTurn)
        return {
          state: 'running',
          nativeRequestId: clientUserMessageId,
          nativeTurnId: observedTurn ?? this.ownedTurn,
        };
      return {
        state: 'unknown_submit',
        nativeRequestId: clientUserMessageId,
        nativeTurnId: this.ownedTurn,
        errorText: 'Codex ' + phase + '结果未确认，只对账，不重发',
      };
    } finally {
      await client.close();
    }
  }
}

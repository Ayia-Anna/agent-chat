import {
  codexClient,
  collectCodexTurn,
  matchCodexTurn,
  turnPage,
  stillOpen,
  RpcError,
  type Json,
  type Client,
  type Turn,
  type CodexThread,
} from './codex-client.ts';
import { prepareCodexThread } from './codex-branch.ts';
import { CodexQuestions } from './codex-questions.ts';
import type { SubmitDeliveryInput, SubmitDeliveryResult } from './types.ts';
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

async function routeAnswer({
  client,
  input,
  threadId,
  oldTurn,
  answer,
  desktop,
  tail,
  supplements,
  stopped,
}: {
  client: Client;
  input: SubmitDeliveryInput;
  threadId: string;
  oldTurn: string;
  answer: string;
  desktop: boolean;
  tail: () => Promise<Turn | undefined>;
  supplements: string[];
  stopped: () => boolean;
}) {
  let recent = await tail();
  if (!recent)
    return {
      state: 'ambiguous' as const,
      nativeTurnId: oldTurn,
      errorText: '原会话有新输入，未发送答案，请核对原会话',
    };
  const inputText = [{ type: 'text', text: answer, text_elements: [] }];
  if (stillOpen(recent)) {
    const id = input.deliveryId + ':input:' + crypto.randomUUID();
    if (stopped() || input.recordCodexInput?.(oldTurn, id) === false)
      return {
        state: 'ambiguous' as const,
        nativeTurnId: oldTurn,
        errorText: '当前任务已暂停或结束，未发送答案',
      };
    try {
      await client.call('turn/steer', {
        threadId,
        expectedTurnId: oldTurn,
        clientUserMessageId: 'agent-chat-' + id,
        input: inputText,
      });
      supplements.push(id);
      return { steered: true as const };
    } catch (error) {
      // The turn can finish while the owner clicks. Continue only on
      // an explicit rejection and an unchanged completed turn. A
      // transport failure may mean the answer already went through.
      if (!(error instanceof RpcError)) throw error;
      recent = await tail();
      if (
        !recent ||
        (recent.status !== 'completed' &&
          !(desktop && stillOpen(recent) && /thread not found|not loaded|active writer/i.test(error.message)))
      )
        return {
          state: 'ambiguous' as const,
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
    stopped() ||
    !input.continueCodex?.(oldTurn, nextId)
  )
    return {
      state: 'ambiguous' as const,
      nativeTurnId: oldTurn,
      errorText: '原轮次已结束，未发送答案，请核对原会话',
    };

  return { nextId, inputText };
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
      const prepared = await prepareCodexThread(
        client,
        input,
        () => this.stopped,
        (value) => {
          phase = value;
        },
      );
      if ('state' in prepared) return prepared;
      const { desktop, model, effort, writable, approvalPolicy, modelMismatch } = prepared;
      if (prepared.threadId !== threadId) {
        threadId = this.threadId = prepared.threadId;
        questions?.setThread(threadId);
      }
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
            const action = await routeAnswer({
              client,
              input,
              threadId,
              oldTurn,
              answer,
              desktop,
              tail,
              supplements,
              stopped: () => this.stopped,
            });
            if (action.state) return action;
            if (action.steered) continue;
            const { nextId, inputText } = action;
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

import { setTimeout as delay } from 'node:timers/promises';
import {
  currentThread,
  turnPage,
  stillOpen,
  RpcError,
  type Client,
  type CodexThread,
} from './codex-client.ts';
import type { SubmitDeliveryInput, SubmitDeliveryResult } from './types.ts';
import { linkCodexSidebar } from './codex-sidebar.ts';
import { readCodexProject, codexAccountKey } from './codex-projects.ts';
import { folderSetKey } from '../project-folders.ts';
import { ensureCodexTrust } from './codex-trust.ts';
import { desktopHasProjectWrite } from './codex-desktop.ts';

async function attempt(
  firstAttempt: boolean,
  client: Client,
  input: SubmitDeliveryInput,
  stopped: () => boolean,
  setPhase: (value: string) => void,
): Promise<
  | { waiting: 'codex_write' | 'codex_model' }
  | SubmitDeliveryResult
  | {
      desktop: boolean;
      model: SubmitDeliveryInput['model'];
      effort: SubmitDeliveryInput['effort'];
      writable: string[] | undefined;
      approvalPolicy: string;
    }
> {
  const threadId = input.binding.nativeSessionId;
  const call = client.call;
  const receipt = input.codexProject;
  const listed = await currentThread(client, threadId, input.binding.projectPath);
  if (!listed && !receipt) {
    return { state: 'failed', errorText: '当前账号下找不到对应项目的原始线程，请重新发现，未发送' };
  }
  const { thread } = await call<{ thread: CodexThread }>('thread/read', { threadId });
  if (thread.id !== threadId || thread.parentThreadId || thread.ephemeral) throw Error('Thread mismatch');
  const queue = await call<{ data: unknown[] }>('thread/queue/list', { threadId, limit: 1 });
  const last = (await turnPage(client, threadId, 1, 'notLoaded')).data;
  const project = receipt?.projectId ? await readCodexProject(client, receipt) : undefined;
  if (
    receipt &&
    (thread.projectId !== receipt.projectId ||
      !thread.cwd ||
      folderSetKey([thread.cwd]) !== folderSetKey([receipt.roots[0]]) ||
      (receipt.projectId && !project) ||
      (!listed && last.length) ||
      receipt.accountKey !== (await codexAccountKey(client)))
  ) {
    return { state: 'failed', errorText: '无法核对新对话的账号或原生项目，请检查登录和文件夹，未发送' };
  }
  if (queue.data.length || (last[0] && stillOpen(last[0])) || thread.status?.type === 'active') {
    return { state: 'queued_not_woken', deferred: true };
  }
  if (stopped()) return { state: 'cancelled' };
  let desktop = false;
  const writable = input.nativeOutput && receipt?.projectId ? receipt.roots : undefined;
  if (input.canPrepare?.() === false) return { state: 'queued_not_woken', deferred: true };
  if (firstAttempt && receipt && project?.name) {
    // The legacy desktop index is a cache. A locked or incompatible cache
    // must not prevent delivery to a verified native project.
    try {
      linkCodexSidebar(receipt, threadId, project.name);
    } catch {
      // Leave conflicting desktop assignments untouched.
    }
  }
  if (writable && firstAttempt) {
    setPhase('核对项目信任');
    if ((await ensureCodexTrust(client, writable[0])) === 'untrusted')
      return { state: 'failed', errorText: 'Codex 已明确将项目主目录设为不信任，未修改权限或发送消息。' };
    if (stopped()) return { state: 'cancelled' };
  }
  setPhase('恢复');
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
  const { model, effort } = input;
  const modelMismatch = !!(
    (model && model !== thread.model) ||
    (effort && effort !== thread.reasoningEffort)
  );
  if (desktop && writable && receipt) {
    if (!desktopHasProjectWrite(threadId, receipt)) return { waiting: 'codex_write' };
    if (modelMismatch) return { waiting: 'codex_model' };
  }
  if (stopped()) return { state: 'cancelled' };
  if (desktop && modelMismatch)
    return {
      state: 'failed',
      errorText: '桌面正持有该对话，无法覆盖模型。请选择跟随原会话或先在 Codex 中切换。',
    };
  return { desktop, model, effort, writable, approvalPolicy };
}

// Queue items inherit the current owner's sandbox. Retry only the preflight,
// never the message. Revalidate account, roots and native activity each time.
export async function prepareCodexThread(
  client: Client,
  input: SubmitDeliveryInput,
  stopped: () => boolean,
  setPhase: (value: string) => void,
) {
  let previous: string | undefined;
  let networkRetries = 0;
  let desktopRetries = 0;
  for (;;) {
    // Only errors in the initial read phase can restart the preflight.
    setPhase('核对原线程');
    let reading = true;
    let result: Awaited<ReturnType<typeof attempt>> | { waiting: 'codex_network' };
    try {
      result = await attempt(desktopRetries === 0, client, input, stopped, (phase) => {
        reading = false;
        setPhase(phase);
      });
    } catch (error) {
      if (stopped()) return { state: 'cancelled' as const };
      const message = error instanceof Error ? error.message : '';
      if (
        /\b401\b|unauthorized|authentication required|not logged in|invalid_grant|请先登录 Codex|账号标识/i.test(
          message,
        )
      )
        return {
          state: 'failed' as const,
          reasonCode: 'codex_auth' as const,
          errorText: '无法验证 Codex 登录状态，未发送。请检查登录后重试。',
        };
      if (
        !reading ||
        !/timeout|timed out|deadline exceeded|network|connection (?:reset|refused|closed)|fetch failed|ECONNRESET|ETIMEDOUT|\b50[234]\b|超时|进程断开/i.test(
          message,
        )
      )
        throw error;
      if (!client.usable() || networkRetries++ >= 2)
        return {
          state: 'failed' as const,
          reasonCode: 'codex_network' as const,
          errorText: 'Codex 连接中断或响应超时，未发送。请检查连接后重试。',
        };
      result = { waiting: 'codex_network' };
    }
    if (!('waiting' in result)) return result;
    if (stopped()) return { state: 'cancelled' as const };
    if (result.waiting !== 'codex_network' && desktopRetries++ >= 2) {
      return {
        state: 'failed' as const,
        reasonCode: result.waiting,
        errorText:
          result.waiting === 'codex_write'
            ? 'Codex 桌面端仍占用原对话，无法确认项目可写。未发送，请在原对话切换到项目可写权限后再试。'
            : 'Codex 桌面端仍占用原对话，模型或推理强度与成员设置不一致。未发送，请核对原对话设置。',
      };
    }
    if (result.waiting !== previous) input.onCodexWait?.(result.waiting);
    previous = result.waiting;
    for (let tick = 0; tick < 4; tick++) {
      if (stopped()) return { state: 'cancelled' as const };
      if (input.canPrepare?.() === false) return { state: 'queued_not_woken' as const, deferred: true };
      await delay(500);
    }
  }
}

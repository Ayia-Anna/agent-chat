import {
  currentThread,
  turnPage,
  stillOpen,
  RpcError,
  type Client,
  type CodexThread,
} from './codex-client.ts';
import type { SubmitDeliveryInput, SubmitDeliveryResult } from './types.ts';
import { checkCodexProject, codexAccountKey } from './codex-projects.ts';
import { folderSetKey } from '../project-folders.ts';
import { linkCodexSidebar } from './codex-sidebar.ts';
import { desktopHasProjectWrite } from './codex-desktop.ts';
export async function prepareCodexThread(
  client: Client,
  input: SubmitDeliveryInput,
  stopped: () => boolean,
  setPhase: (value: string) => void,
): Promise<
  | SubmitDeliveryResult
  | {
      threadId: string;
      desktop: boolean;
      model: SubmitDeliveryInput['model'];
      effort: SubmitDeliveryInput['effort'];
      writable: string[] | undefined;
      approvalPolicy: string;
      modelMismatch: boolean;
    }
> {
  let threadId = input.binding.nativeSessionId;
  const call = client.call;
  setPhase('核对原线程');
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
  if (stopped()) return { state: 'cancelled' };
  setPhase('恢复');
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
    if (stopped()) return { state: 'cancelled' };
    if (input.canPrepare?.() === false) return { state: 'queued_not_woken', deferred: true };
    if (!input.adoptCodexBranch) return { state: 'failed', errorText: '无法接续原项目的可写会话，未发送' };
    setPhase('创建项目可写分支');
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
    // Journal before any further RPC. Even a crash during validation
    // must leave a way to locate a new, unbound desktop thread.
    if (typeof target?.id === 'string' && target.id && target.id !== threadId)
      input.recordCodexFork?.(target.id);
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
    if (stopped() || !input.adoptCodexBranch(target.id, title)) return { state: 'cancelled' };
    threadId = target.id;
    // Legacy sidebar metadata is best-effort. The authoritative project was verified above.
    try {
      linkCodexSidebar(receipt, threadId, writable[0].split(/[\\/]/).pop() || title);
    } catch {
      /* A locked desktop index must not drop a verified new binding. */
    }

    desktop = false;
  }
  if (stopped()) return { state: 'cancelled' };

  return { threadId, desktop, model, effort, writable, approvalPolicy, modelMismatch: !!modelMismatch };
}

import { antigravityModelId, antigravityEffort } from './antigravity-models.ts';
import {
  antigravityCall,
  antigravityProject,
  checkAntigravityProject,
  type AntigravityProject,
} from './antigravity-projects.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { desktopConversationService, type ConversationService } from './antigravity-host.ts';
import { antigravityNoticeFinished, pollAntigravityQuestions } from './antigravity-questions.ts';
import type { RoomStore } from '../store.ts';
import { runTool } from './process.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BindingRecord, CapabilityDeclaration, ProductId } from '@agent-chat/shared';
import type {
  AgentAdapter,
  DiscoveredSession,
  ReconcileResult,
  SubmitDeliveryInput,
  SubmitDeliveryResult,
} from './types.ts';

const ANTIGRAVITY_CAP: CapabilityDeclaration = {
  discover: 'pair',
  deliver: 'sidecar',
  wake: 'unverified',
  reply: 'explicit_mcp',
  stream: false,
  cancel: 'manual',
  idempotentSend: false,
  toolIsolation: 'host_policy',
};

type Conversation = {
  id?: string;
  projectId?: string;
  parentConversationId?: string;
  metadata?: {
    projectId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    environmentId?: string;
  };
  state?: { runState?: string };
};

function matchesRoot(c: Conversation, projectId: string | null) {
  const m = c.metadata;
  if (
    c.parentConversationId ||
    m?.parentConversationId ||
    (m?.rootConversationId && m.rootConversationId !== c.id)
  )
    return false;
  const ids = [c.projectId, m?.projectId].filter(Boolean);
  return projectId
    ? ids.length > 0 && ids.every((id) => id === projectId) && !m?.environmentId
    : ids.every((id) => id === 'outside-of-project');
}

export function locateAgentApiBat(customPath?: string | null): string | null {
  if (customPath && fs.existsSync(customPath)) return customPath;
  const candidate = path.join(os.homedir(), '.gemini', 'antigravity', 'bin', 'agentapi.bat');
  return fs.existsSync(candidate) ? candidate : null;
}

/**
 * Real Antigravity adapter (Section 04.2):
 * - Queues authorized short fixed-arg notices for the Antigravity Sidecar (`agentapi send-message`)
 * - Optionally queries `product.v1.ConversationService` ONLY when host env vars
 *   are injected or the desktop's loopback hub has been verified
 * - Never concatenates raw chat bodies into `agentapi.bat` command lines (T11)
 * - Replies arrive via authenticated MCP `room_reply(deliveryId, text, refs)`
 */
export class AntigravityAdapter implements AgentAdapter {
  readonly product: ProductId = 'antigravity';
  readonly displayName = 'Antigravity';
  private customBinaryPath: string | null = null;
  private readonly injected: ConversationService | null;
  private readonly desktop: boolean;
  private lookup?: Promise<ConversationService | null>;
  private validUntil = 0;

  constructor(service: ConversationService | null = null, desktop = false) {
    this.injected = service;
    this.desktop = desktop;
  }

  private async service() {
    if (this.injected || !this.desktop) return this.injected;
    if (!this.lookup || this.validUntil < Date.now()) {
      this.validUntil = Date.now() + 15000;
      this.lookup = desktopConversationService();
    }
    return this.lookup;
  }

  async canCreate() {
    return !!(await this.service());
  }

  pollInteractions(store: RoomStore) {
    return pollAntigravityQuestions(store, () => this.service());
  }

  async closedTurnFinished(binding: BindingRecord, id: string, claim: string) {
    const host = await this.service();
    if (!host) return false;
    const conversation = binding.nativeSessionId;
    const c = await antigravityCall<Conversation>(host, 'GetConversation', { conversationId: conversation });
    if (c.id !== conversation || c.state?.runState !== 'RUN_STATE_IDLE') return false;
    return antigravityNoticeFinished(host, {
      id,
      binding: binding.id,
      conversation,
      claim,
      epoch: binding.bindingEpoch,
    });
  }

  async createSession(input: {
    title: string;
    projectName: string;
    folders: string[];
    model?: string;
    effort?: string;
    onCreated?: (id: string, receipt: DiscoveredSession) => void;
  }): Promise<DiscoveredSession> {
    const host = await this.service();
    if (!host) throw new RangeError('未连接 Antigravity 会话服务');
    try {
      const receipt = await antigravityProject(host, input.projectName, input.folders);
      const { conversation } = await antigravityCall<{ conversation: Conversation }>(
        host,
        'CreateConversation',
        {
          title: input.title,
          projectId: receipt.projectId ?? undefined,
          model: input.model ? antigravityModelId(input.model, input.effort) : undefined,
        },
      );
      if (
        !conversation?.id ||
        !/^[a-zA-Z0-9_-]{4,80}$/.test(conversation.id) ||
        !matchesRoot(conversation, receipt.projectId)
      )
        throw new RangeError('Antigravity 返回的对话或项目不匹配，请核对原生端');
      const session: DiscoveredSession = {
        nativeSessionId: conversation.id,
        nativeTitle: input.title,
        projectPath: input.folders[0] ?? '',
        surface: 'antigravity-app',
        onlineState: 'manual_collect',
        capabilities: ANTIGRAVITY_CAP,
        model: input.model ?? 'flash',
        effort: antigravityEffort(input.model ?? 'flash', input.effort),
        antigravityProject: receipt,
      };
      input.onCreated?.(conversation.id, session);
      if (!(await this.verifyCreated(session, input.folders)))
        throw new RangeError('Antigravity 未确认新对话与项目，请在未完成邀请中核对');
      return session;
    } catch (error) {
      if (error instanceof RangeError) throw error;
      throw new RangeError('Antigravity 创建结果未知，请先在原生端核对');
    }
  }

  async verifyCreated(session: DiscoveredSession, folders: string[]) {
    const host = await this.service();
    const receipt = session.antigravityProject;
    if (!host || !receipt || JSON.stringify(receipt.roots) !== JSON.stringify(folders)) return false;
    const c = await antigravityCall<Conversation>(host, 'GetConversation', {
      conversationId: session.nativeSessionId,
    });
    return (
      c.id === session.nativeSessionId &&
      c.state?.runState === 'RUN_STATE_IDLE' &&
      matchesRoot(c, receipt.projectId) &&
      (await checkAntigravityProject(host, receipt))
    );
  }

  async probe(customBinaryPath?: string | null) {
    if (customBinaryPath !== undefined) this.customBinaryPath = customBinaryPath;
    const bat = locateAgentApiBat(this.customBinaryPath);
    const service = await this.service();
    const hasConvService = !!service;

    if (!bat) {
      return {
        product: this.product,
        name: this.displayName,
        detectedStatus: 'not_installed' as const,
        version: null,
        binaryPath: null,
        detail: '未检测到 ~/.gemini/antigravity/bin/agentapi.bat',
        capabilities: ANTIGRAVITY_CAP,
      };
    }

    const help = await runTool('cmd.exe', ['/c', bat, '--help'], 8000);
    const out = `${help.stdout || ''}\n${help.stderr || ''}`;
    const hasSend = out.includes('send-message');

    return {
      product: this.product,
      name: this.displayName,
      detectedStatus: hasSend ? ('found' as const) : ('needs_auth' as const),
      version: service?.version || 'App (agentapi)',
      binaryPath: bat,
      detail: hasConvService
        ? '已连接 Antigravity 会话服务。群聊收发需启用桥接插件。'
        : '已发现 agentapi.bat；需安装并启用 plugins/antigravity-agent-chat 全局插件以接入 Sidecar、Hook 与 MCP',
      capabilities: {
        ...ANTIGRAVITY_CAP,
        discover: (hasConvService ? 'list' : 'pair') as CapabilityDeclaration['discover'],
      },
    };
  }

  async discover(projectPath?: string, unassigned = false): Promise<DiscoveredSession[]> {
    const env = await this.service();
    if (!env) return [];
    try {
      const res = await fetch(`http://${env.address}/product.v1.ConversationService/ListConversations`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': env.csrf,
        },
        body: JSON.stringify({ pageSize: 30, parentConversationId: '', includeArchived: false }),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { conversations?: Array<Record<string, unknown>> };
      const list = data.conversations ?? [];
      return list
        .filter(
          (c) =>
            typeof c.id === 'string' &&
            !!c.id &&
            !c.parentConversationId &&
            (!unassigned || matchesRoot(c, null)),
        )
        .map<DiscoveredSession>((c) => {
          const state = (c.state as Record<string, unknown> | undefined) ?? {};
          const ann = (c.annotations as Record<string, unknown> | undefined) ?? {};
          const runState = String(state.runState ?? 'RUN_STATE_IDLE');
          const title = String(ann.title || state.summary || `Antigravity ${String(c.id).slice(-4)}`);
          return {
            nativeSessionId: String(c.id),
            nativeTitle: title.slice(0, 80),
            // The caller's search path is not evidence of the host workspace.
            projectPath: typeof c.projectPath === 'string' ? c.projectPath : '',
            surface: 'antigravity-app',
            onlineState: runState === 'RUN_STATE_RUNNING' ? 'waiting_human' : 'manual_collect',
            capabilities: ANTIGRAVITY_CAP,
          };
        })
        .filter((s) => !projectPath || s.projectPath === projectPath);
    } catch {
      return [];
    }
  }

  async verify(binding: BindingRecord, project?: AntigravityProject) {
    if (binding.status !== 'active')
      return { ok: false, onlineState: 'offline' as const, reason: '绑定已撤销' };
    const env = await this.service();
    if (env) {
      try {
        const res = await fetch(`http://${env.address}/product.v1.ConversationService/GetConversation`, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(4000),
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': env.csrf,
          },
          body: JSON.stringify({ conversationId: binding.nativeSessionId }),
        });
        if (res.ok) {
          const data = (await res.json()) as Conversation;
          if (data.id !== binding.nativeSessionId)
            return { ok: false, onlineState: 'offline' as const, reason: '返回的会话 ID 不匹配' };
          if (project && !matchesRoot(data, project.projectId))
            return {
              ok: false,
              onlineState: 'offline' as const,
              reason: 'Antigravity 对话所属项目已变化，未投递',
            };
          const rs = data.state?.runState;
          if (rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING') {
            return { ok: true, onlineState: 'waiting_human' as const, reason: `原会话状态：${rs}` };
          }
          if (rs === 'RUN_STATE_IDLE') {
            if (project && !(await checkAntigravityProject(env, project)))
              return {
                ok: false,
                onlineState: 'offline' as const,
                reason: 'Antigravity 原项目或源文件夹已变化，未投递',
              };
            return { ok: true, onlineState: 'manual_collect' as const };
          }
        } else if (res.status === 404) {
          return { ok: false, onlineState: 'offline' as const, reason: '找不到原会话' };
        }
      } catch {
        // Legacy manual pairings may collect through MCP without desktop discovery.
      }
    }
    if (project)
      return {
        ok: false,
        onlineState: 'offline' as const,
        reason: '无法核对 Antigravity 对话和原项目，未投递',
      };
    return {
      ok: true,
      onlineState: 'manual_collect' as const,
      reason: '无法确认宿主状态，可配对或等待原会话确认',
    };
  }

  async submit(input: SubmitDeliveryInput): Promise<SubmitDeliveryResult> {
    if (!/^[a-zA-Z0-9_-]{4,80}$/.test(input.binding.nativeSessionId)) {
      return { state: 'failed', errorText: '无效的 Antigravity 对话 ID 格式' };
    }
    if (input.antigravityProject || (await this.service())) {
      let status = await this.verify(input.binding, input.antigravityProject);
      // room_reply is published before the host finishes its final step.
      // Poll status only. Never send a second notification to wake a busy chat.
      const deadline = Date.now() + 12000;
      while (!input.steer && status.ok && status.onlineState === 'waiting_human' && Date.now() < deadline) {
        if (input.canSubmit?.() === false) return { state: 'cancelled' };
        await sleep(600);
        status = await this.verify(input.binding, input.antigravityProject);
        if (status.reason && status.onlineState !== 'waiting_human')
          return { state: 'failed', errorText: '无法确认原会话已空闲，未投递' };
      }
      if (status.ok && !input.steer && status.onlineState === 'waiting_human')
        return { state: 'queued_not_woken', deferred: true };
      if (!status.ok) return { state: 'failed', errorText: status.reason || '原会话正忙，未投递' };
      if (input.canSubmit?.() === false) return { state: 'cancelled' };
    }
    // The scheduler persists this state; only RoomStore.claimSidecar may claim it.
    return {
      state: 'queued_not_woken',
      nativeRequestId: input.deliveryId,
      errorText: '已入队等待 Antigravity Sidecar 投递或原窗口通过 MCP room_read 手动收取',
    };
  }

  async reconcile(): Promise<ReconcileResult> {
    return {
      state: 'queued_not_woken',
      errorText: '等待 Antigravity 原对话调用 room_reply 回传结果',
    };
  }

  async cancel() {
    return {
      cancelled: false,
      detail: '已阻止房间后续派单；若 Sidecar 已送出通知，原窗口可能仍在运行',
    };
  }
}

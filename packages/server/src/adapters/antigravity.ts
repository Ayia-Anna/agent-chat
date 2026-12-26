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

export function locateAgentApiBat(customPath?: string | null): string | null {
  if (customPath && fs.existsSync(customPath)) return customPath;
  const candidate = path.join(os.homedir(), '.gemini', 'antigravity', 'bin', 'agentapi.bat');
  return fs.existsSync(candidate) ? candidate : null;
}

/**
 * Real Antigravity adapter (Section 04.2):
 * - Queues authorized short fixed-arg notices for the Antigravity Sidecar (`agentapi send-message`)
 * - Optionally queries `product.v1.ConversationService` ONLY when host env vars
 *   (`ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN`) are injected into a supported runtime
 * - Never concatenates raw chat bodies into `agentapi.bat` command lines (T11)
 * - Replies arrive via authenticated MCP `room_reply(deliveryId, text, refs)`
 */
export class AntigravityAdapter implements AgentAdapter {
  readonly product: ProductId = 'antigravity';
  readonly displayName = 'Antigravity';
  private customBinaryPath: string | null = null;
  private readonly service: { address: string; csrf: string } | null;
  constructor(service: { address: string; csrf: string } | null = null) {
    this.service = service;
  }

  async probe(customBinaryPath?: string | null) {
    if (customBinaryPath !== undefined) this.customBinaryPath = customBinaryPath;
    const bat = locateAgentApiBat(this.customBinaryPath);
    const hasConvService = Boolean(this.service);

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
      version: 'App (agentapi)',
      binaryPath: bat,
      detail: hasConvService
        ? '已发现 agentapi.bat 且当前运行环境存在 ConversationService 注入（需启用桥接插件并验证普通旧对话唤醒）'
        : '已发现 agentapi.bat；需安装并启用 plugins/antigravity-agent-chat 全局插件以接入 Sidecar、Hook 与 MCP',
      capabilities: {
        ...ANTIGRAVITY_CAP,
        discover: (hasConvService ? 'list' : 'pair') as CapabilityDeclaration['discover'],
      },
    };
  }

  async discover(projectPath?: string): Promise<DiscoveredSession[]> {
    const env = this.service;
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
        .filter((c) => typeof c.id === 'string' && !!c.id && !c.parentConversationId)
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

  async verify(binding: BindingRecord) {
    if (binding.status !== 'active')
      return { ok: false, onlineState: 'offline' as const, reason: '绑定已撤销' };
    const env = this.service;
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
          const data = (await res.json()) as { id?: string; state?: { runState?: string } };
          if (data.id !== binding.nativeSessionId)
            return { ok: false, onlineState: 'offline' as const, reason: '返回的会话 ID 不匹配' };
          const rs = data.state?.runState;
          if (rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING') {
            return { ok: true, onlineState: 'waiting_human' as const, reason: `原会话状态：${rs}` };
          }
          if (rs === 'RUN_STATE_IDLE') return { ok: true, onlineState: binding.onlineState };
        } else if (res.status === 404) {
          return { ok: false, onlineState: 'offline' as const, reason: '找不到原会话' };
        }
      } catch {
        // Fallback cleanly to manual_collect without failing
      }
    }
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
    if (this.service) {
      const status = await this.verify(input.binding);
      if (!status.ok || status.onlineState === 'waiting_human')
        return { state: 'failed', errorText: status.reason || '原会话正忙，未投递' };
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

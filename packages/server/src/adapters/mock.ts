import type { BindingRecord, CapabilityDeclaration, ProductId } from '@agent-chat/shared';
import type { AgentAdapter, DiscoveredSession, ReconcileResult, SubmitDeliveryInput, SubmitDeliveryResult } from './types.ts';

const MOCK_CAP: CapabilityDeclaration = {
  discover: 'list',
  deliver: 'mock',
  wake: 'verified',
  reply: 'mock',
  stream: false,
  cancel: 'protocol',
  idempotentSend: true,
  toolIsolation: 'room_sandbox',
};

export interface MockFaultRule {
  mode: 'reply' | 'queued_not_woken' | 'busy' | 'error' | 'timeout';
  delayMs?: number;
  customReply?: string;
}

/**
 * Isolated MockAdapter for demo workspace ("星港计划") & automated contract tests.
 * Never touches real user sessions, files, or external LLMs.
 */
export class MockAdapter implements AgentAdapter {
  readonly product: ProductId = 'mock';
  readonly displayName = 'Mock Simulator';
  private faults = new Map<string, MockFaultRule>();

  setFault(nativeSessionId: string, rule: MockFaultRule | null): void {
    if (!rule) this.faults.delete(nativeSessionId);
    else this.faults.set(nativeSessionId, rule);
  }

  async probe() {
    return {
      product: this.product,
      name: this.displayName,
      detectedStatus: 'mock_only' as const,
      version: 'mock-0.1.0',
      binaryPath: null,
      detail: '本地隔离模拟适配器（不调用真实模型）',
      capabilities: MOCK_CAP,
    };
  }

  async discover(): Promise<DiscoveredSession[]> {
    return [];
  }

  async verify(binding: BindingRecord) {
    return { ok: binding.status === 'active', onlineState: binding.onlineState };
  }

  async submit(input: SubmitDeliveryInput): Promise<SubmitDeliveryResult> {
    const fault = this.faults.get(input.binding.nativeSessionId);
    if (fault?.delayMs) {
      await new Promise((r) => setTimeout(r, fault.delayMs));
    }

    if (fault?.mode === 'queued_not_woken') {
      return {
        state: 'queued_not_woken',
        nativeRequestId: `mock_req_${input.deliveryId}`,
        errorText: '队列已接收但目标会话未唤醒，等待人工确认或原窗口打开',
      };
    }
    if (fault?.mode === 'busy') {
      return {
        state: 'queued_not_woken',
        nativeRequestId: `mock_req_${input.deliveryId}`,
        errorText: '目标会话正忙（模拟 turn.agent_busy），已入队等待空闲',
      };
    }
    if (fault?.mode === 'error') {
      return {
        state: 'unknown_submit',
        nativeRequestId: `mock_req_${input.deliveryId}`,
        errorText: '模拟投递异常，结果未知，需对账后决定是否继续',
      };
    }
    if (fault?.mode === 'timeout') {
      return {
        state: 'failed',
        nativeRequestId: `mock_req_${input.deliveryId}`,
        errorText: '响应超时（不影响其余独立发言成员）',
      };
    }

    const reply =
      fault?.customReply ??
      this.synthesizeDemoReply(
        input.recipientDisplayName,
        input.binding.product,
        input.binding.sessionTail,
        input.promptText,
      );

    return {
      state: 'candidate',
      nativeRequestId: `mock_req_${input.deliveryId}`,
      nativeTurnId: `mock_turn_${input.deliveryId}`,
      immediateReplyText: reply,
    };
  }

  async reconcile(_binding: BindingRecord, deliveryId: string): Promise<ReconcileResult> {
    return {
      state: 'accepted',
      errorText: `mock reconcile ok for ${deliveryId}`,
    };
  }

  async cancel(): Promise<{ cancelled: boolean; detail: string }> {
    return { cancelled: true, detail: '已取消本地模拟投递' };
  }

  private synthesizeDemoReply(name: string, product: ProductId, tail: string, prompt: string): string {
    const shortQ = prompt.replace(/\s+/g, ' ').slice(0, 48);
    return `[模拟回复 · ${name} (${product}/${tail})] 已结合本会话既有上下文审阅「${shortQ}」。建议先在不改动原文件的前提下记录基线指标，再由指定复核成员确认边界条件（当前为本地演示模式，未调用真实模型）。`;
  }
}

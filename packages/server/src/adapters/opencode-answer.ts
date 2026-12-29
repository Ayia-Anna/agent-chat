import type { ToolPart } from '../outputs.ts';
import type { ReconcileResult } from './types.ts';
// The host may be finished even though there is no usable reply to publish.
export type OpenCodeResult = ReconcileResult & { hostIdle?: true };

export interface Entry {
  type: string;
  id?: string;
  finish?: string;
  outcome?: string;
  error?: unknown;
  metadata?: { source?: string; jobID?: string; state?: string };
  time?: { completed?: number };
  content?: ToolPart[];
}
export function matchAnswer(
  desc: Entry[],
  requestId: string,
  tools: ToolPart[] = [],
  supplements: string[] = [],
): OpenCodeResult {
  if (!Array.isArray(desc)) return { state: 'unknown_submit' };
  const i = desc.findIndex((m) => m.id === requestId && m.type === 'user');
  if (i < 0) return { state: 'unknown_submit' };
  let reply = '';
  const jobs = new Set<string>();
  let assistantFailed = false;
  for (const entry of desc.slice(0, i).reverse()) {
    // Image jobs resume the same turn through a synthetic notification after a preliminary stop.
    if (entry.type === 'synthetic') {
      const meta = entry.metadata;
      if (meta?.source !== 'generate_image' || !meta.jobID || !jobs.delete(meta.jobID))
        return { state: 'ambiguous' };
      reply = '';
      continue;
    }
    if (entry.type === 'idle') {
      if (jobs.size && entry.outcome === 'succeeded') continue;
      if (entry.outcome === 'failed' || entry.outcome === 'interrupted') {
        return {
          state: 'failed',
          errorText: 'OpenCode 轮次失败或已中断，请在原会话核对服务商额度与错误详情',
        };
      }
      if (entry.outcome !== 'succeeded') return { state: 'ambiguous' };
      if (assistantFailed || (!reply && !tools.length)) return { state: 'ambiguous', hostIdle: true };
      return { state: 'candidate', replyText: reply };
    }
    if (entry.type === 'user') {
      const mergedInto = supplements.find((id) => 'msg_' + id === entry.id);
      if (mergedInto) return { state: 'published', mergedInto };
    }
    if (entry.type !== 'assistant' || reply) return { state: 'ambiguous' };
    if (entry.finish === 'error' || entry.error) {
      assistantFailed = true;
      continue;
    }
    for (const part of entry.content ?? []) {
      if (part.type !== 'tool') continue;
      tools.push(part);
      for (const call of part.state?.metadata?.toolCalls ?? []) {
        if (call.tool === 'generate_image' && call.status === 'completed' && call.metadata?.jobID)
          jobs.add(call.metadata.jobID);
      }
    }
    if (entry.finish === 'tool-calls') continue;
    if (entry.finish !== 'stop' || !entry.time?.completed) return { state: 'running' };
    // The same user turn can recover from a transient provider error before idle.
    assistantFailed = false;
    reply = (entry.content ?? [])
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('')
      .trim();
  }
  return { state: 'running' };
}

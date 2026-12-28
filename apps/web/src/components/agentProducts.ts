import type { ProductId } from '@agent-chat/shared';
import { PRODUCT_LABELS } from './chatLabels';

export const agentProducts: { id: ProductId; label: string }[] = (
  ['codex', 'antigravity', 'opencode', 'deepseek-harness', 'kimi-code'] as const
).map((id) => ({ id, label: PRODUCT_LABELS[id] }));

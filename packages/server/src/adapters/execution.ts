import type { BindingRecord, ProductId } from '@agent-chat/shared';
import type { RoomStore } from '../store.ts';
import type { SubmitDeliveryInput } from './types.ts';

type ExecutionPolicy = {
  execution: 'inline' | 'worker' | 'async' | 'sidecar';
  steer: 'next' | 'in_flight_rpc' | 'native_queue' | 'cancel_resume' | 'sidecar_notice';
  reconcile: 'none' | 'turn' | 'inbox';
  requestPrefix?: string;
  preflightPrefix?: string;
  refundBeforeStart: boolean;
  project?: (
    store: RoomStore,
    id: string,
  ) => Pick<SubmitDeliveryInput, 'codexProject' | 'antigravityProject'>;
};
const acp: ExecutionPolicy = {
  execution: 'worker',
  steer: 'cancel_resume',
  reconcile: 'none',
  refundBeforeStart: true,
};
const policies: Partial<Record<ProductId, ExecutionPolicy>> = {
  mock: { execution: 'inline', steer: 'next', reconcile: 'none', refundBeforeStart: false },
  'kimi-code': acp,
  'deepseek-harness': acp,
  codex: {
    execution: 'worker',
    steer: 'in_flight_rpc',
    reconcile: 'turn',
    requestPrefix: 'agent-chat-',
    preflightPrefix: 'preflight-',
    refundBeforeStart: true,
    project(store, id) {
      const row = store.db.prepare('SELECT * FROM codex_session_projects WHERE binding_id=?').get(id);
      return row
        ? {
            codexProject: {
              projectId: row.project_id as string | null,
              roots: JSON.parse(String(row.roots)),
              accountKey: String(row.account_key),
            },
          }
        : {};
    },
  },
  opencode: {
    execution: 'async',
    steer: 'native_queue',
    reconcile: 'inbox',
    requestPrefix: 'msg_',
    refundBeforeStart: false,
  },
  antigravity: {
    execution: 'sidecar',
    steer: 'sidecar_notice',
    reconcile: 'none',
    refundBeforeStart: true,
    project(store, id) {
      const row = store.db
        .prepare('SELECT project_id,roots FROM antigravity_session_projects WHERE binding_id=?')
        .get(id);
      return row
        ? {
            antigravityProject: {
              projectId: row.project_id as string | null,
              roots: JSON.parse(String(row.roots)),
            },
          }
        : {};
    },
  },
};
export function executionPolicy(binding: Pick<BindingRecord, 'isDemo' | 'product'>): ExecutionPolicy {
  const policy = policies[binding.isDemo ? 'mock' : binding.product];
  if (!policy) throw new Error('缺少会话执行策略');
  return policy;
}
// Parameters for SQLite are built exclusively from the local registry.
export function productsFor(match: (policy: ExecutionPolicy) => boolean) {
  return JSON.stringify(Object.keys(policies).filter((key) => match(policies[key as ProductId]!)));
}
export const pollingProducts = JSON.stringify(
  Object.entries(policies)
    .filter(([, p]) => p.reconcile !== 'none')
    .map(([product, p]) => ({ product, mode: p.reconcile, prefix: p.requestPrefix })),
);

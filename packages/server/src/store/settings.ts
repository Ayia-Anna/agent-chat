import type { RoomStore } from '../store.ts';
import { type ProductId } from '@agent-chat/shared';
import { DEFAULT_ROOM_BUDGET, nowIso, roomBudgetLimit } from './shared.ts';
export function setConnectorConfig(
  this: RoomStore,
  product: ProductId,
  enabled: boolean,
  customBinaryPath?: string | null,
  endpointUrl?: string | null,
  demo = false,
): void {
  const ts = nowIso();
  this.db
    .prepare(
      `INSERT INTO connector_configs (product, enabled, custom_binary_path, endpoint_url, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(product) DO UPDATE SET enabled = excluded.enabled, custom_binary_path = COALESCE(excluded.custom_binary_path, custom_binary_path), endpoint_url = COALESCE(excluded.endpoint_url, endpoint_url), updated_at = excluded.updated_at`,
    )
    .run(
      demo ? 'demo:' + product : product,
      enabled ? 1 : 0,
      customBinaryPath ?? null,
      endpointUrl ?? null,
      ts,
    );
  this.emitEvent(null, 'connector.updated', { product, enabled });
}

export function getConnectorConfig(
  this: RoomStore,
  product: ProductId,
  demo = false,
): { enabled: boolean; customBinaryPath: string | null; endpointUrl: string | null } | null {
  const row = this.db
    .prepare('SELECT * FROM connector_configs WHERE product = ?')
    .get(demo ? 'demo:' + product : product) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    enabled: Number(row.enabled) === 1,
    customBinaryPath: (row.custom_binary_path as string | null) ?? null,
    endpointUrl: (row.endpoint_url as string | null) ?? null,
  };
}

export function setPreference(this: RoomStore, key: string, value: unknown): void {
  this.transaction(() => {
    if (key === 'defaultRoomBudget') {
      const cap = roomBudgetLimit(value);
      this.db
        .prepare(
          `UPDATE rooms SET budget_total=?, budget_remaining=min(budget_remaining,?), updated_at=?
        WHERE budget_follows_default=1 AND budget_total<>?`,
        )
        .run(cap, cap, nowIso(), cap);
      this.emitEvent(null, 'budget.defaultChanged', { defaultRoomBudget: cap });
    }
    this.db
      .prepare(
        `INSERT INTO preferences (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), nowIso());
  });
}

export function getPreferences(this: RoomStore): Record<string, unknown> & { defaultRoomBudget: number } {
  const rows = this.db.prepare('SELECT key, value_json FROM preferences').all() as Array<{
    key: string;
    value_json: string;
  }>;
  const out: Record<string, unknown> = {};
  for (const r of rows) out[r.key] = JSON.parse(r.value_json);
  const value = out.defaultRoomBudget;
  const defaultRoomBudget =
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_ROOM_BUDGET;
  return { ...out, defaultRoomBudget };
}

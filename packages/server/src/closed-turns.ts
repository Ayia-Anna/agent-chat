import type { BindingRecord, DeliveryRecord } from '@agent-chat/shared';
import type { AdapterRegistry } from './adapters/registry.ts';
import type { RoomStore } from './store.ts';

// Closing the chat's wait does not stop work in an asynchronous host.
// Workers have their own durable turn_jobs row until the process exits.
export function holdClosedTurn(store: RoomStore, d: DeliveryRecord): void {
  if (
    !d.attemptCount ||
    !['queued_not_woken', 'accepted', 'running', 'unknown_submit', 'ambiguous'].includes(d.state)
  )
    return;
  const binding = store.getBinding(d.bindingId);
  if (!binding || binding.isDemo) return;
  if (binding.product === 'antigravity') {
    // An unclaimed first notice exists only in our queue. A retry can have
    // removed an earlier claim while its original work is still running.
    if (
      d.nativeRequestId !== d.id ||
      (d.attemptCount === 1 &&
        !d.recipientRead &&
        !store.db.prepare('SELECT 1 FROM sidecar_claims WHERE delivery_id=?').get(d.id))
    )
      return;
  } else if (binding.product !== 'opencode' || d.nativeRequestId !== 'msg_' + d.id) return;
  store.db.prepare('INSERT OR IGNORE INTO closed_turns(delivery_id) VALUES (?)').run(d.id);
}

async function finished(
  store: RoomStore,
  adapters: AdapterRegistry,
  binding: BindingRecord,
  d: DeliveryRecord,
) {
  if (binding.product === 'antigravity') {
    const claim = store.db.prepare('SELECT claimed_at FROM sidecar_claims WHERE delivery_id=?').get(d.id);
    return (
      d.nativeRequestId === d.id &&
      !!claim &&
      adapters.antigravity.closedTurnFinished(binding, d.id, String(claim.claimed_at))
    );
  }
  if (binding.product !== 'opencode') return false;
  // A merged input is not a completed turn. Follow only this binding's
  // known supplements until the host has recorded a terminal idle event.
  const connection = adapters.opencode.connectionKey;
  const seen = new Set<string>();
  let current: DeliveryRecord | null = d;
  while (
    current &&
    !seen.has(current.id) &&
    current.bindingId === d.bindingId &&
    current.bindingEpoch === d.bindingEpoch &&
    current.nativeRequestId === 'msg_' + current.id
  ) {
    seen.add(current.id);
    const supplements: string[] = store.db
      .prepare('SELECT delivery_id FROM delivery_supplements WHERE parent_id=?')
      .all(current.id)
      .map((row) => String(row.delivery_id));
    const result = await adapters.opencode.reconcile(
      binding,
      current.id,
      current.nativeRequestId,
      false,
      undefined,
      supplements,
    );
    if (!store.db.isOpen || connection !== adapters.opencode.connectionKey) return false;
    if (!result.mergedInto)
      return result.hostIdle === true || result.state === 'candidate' || result.state === 'failed';
    current = supplements.includes(result.mergedInto) ? store.getDelivery(result.mergedInto) : null;
  }
  return false;
}

async function check(store: RoomStore, adapters: AdapterRegistry, id: string) {
  const d = store.getDelivery(id);
  if (d?.state !== 'cancelled' || d.reasonCode !== 'owner_closed') return;
  const binding = store.getBinding(d.bindingId);
  if (
    !binding ||
    binding.isDemo ||
    binding.status !== 'active' ||
    binding.bindingEpoch !== d.bindingEpoch ||
    store.getConnectorConfig(binding.product)?.enabled === false
  )
    return;
  if (!(await finished(store, adapters, binding, d)) || !store.db.isOpen) return;
  store.transaction(() => {
    const b = store.getBinding(d.bindingId);
    if (
      b?.status !== 'active' ||
      b.bindingEpoch !== d.bindingEpoch ||
      b.nativeSessionKey !== binding.nativeSessionKey ||
      store.getConnectorConfig(b.product)?.enabled === false
    )
      return;
    // A manual release or another instance can win while the host is being read.
    if (store.db.prepare('DELETE FROM closed_turns WHERE delivery_id=?').run(id).changes)
      store.emitEvent(d.roomId, 'delivery.reviewed', { id });
  });
}

const active = new WeakSet<RoomStore>();
export async function pollClosedTurns(store: RoomStore, adapters: AdapterRegistry): Promise<boolean> {
  if (!store.db.isOpen) return false;
  if (active.has(store)) return true;
  const rows = store.db.prepare('SELECT delivery_id FROM closed_turns').all();
  if (!rows.length) return false;
  active.add(store);
  try {
    // Disconnected or inconclusive hosts retain the hold. Never resubmit,
    // publish a late answer, or cancel the original native turn here.
    await Promise.allSettled(rows.map((row) => check(store, adapters, String(row.delivery_id))));
    return true;
  } finally {
    active.delete(store);
  }
}

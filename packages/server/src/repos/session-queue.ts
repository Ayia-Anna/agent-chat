import type { DeliveryRecord } from '@agent-chat/shared';
import type { RoomStore } from '../store.ts';
import { executionPolicy } from '../adapters/execution.ts';
import { nowIso } from '../store/shared.ts';

// Dispatch checks earlier reservations. Wake-up must wait for any scheduled
// dispatcher. The sidecar owns its own FIFO and checks only in-flight work.
export function sessionBusySql(stage: 'dispatch' | 'wake' | 'sidecar') {
  const pending =
    stage === 'sidecar'
      ? ''
      : `OR (x.state='pending'
    AND EXISTS(SELECT 1 FROM rooms r WHERE r.id=x.room_id AND r.status='active')
    ` +
        (stage === 'dispatch' ? 'AND x.rowid<d.rowid' : '') +
        `)`;
  const nativeQueue = stage === 'sidecar' ? '' : "OR (x.state='queued_not_woken' AND x.attempt_count>0)";
  return (
    `EXISTS(SELECT 1 FROM deliveries x JOIN bindings xb ON xb.id=x.binding_id
    WHERE xb.native_session_key=b.native_session_key AND x.id<>d.id AND
      (x.state IN ('submitting','running','accepted','unknown_submit') ` +
    nativeQueue +
    ' ' +
    pending +
    '))'
  );
}

export function waitForSession(store: RoomStore, del: DeliveryRecord, key: string) {
  const db = store.db;
  const parent = db
    .prepare(
      `SELECT s.parent_id,p.state FROM delivery_supplements s JOIN deliveries p ON p.id=s.parent_id
      WHERE s.delivery_id=?`,
    )
    .get(del.id);
  const binding = store.getBinding(del.bindingId);
  if (
    parent &&
    ['accepted', 'running', 'submitting'].includes(String(parent.state)) &&
    binding &&
    ['native_queue', 'sidecar_notice'].includes(executionPolicy(binding).steer)
  )
    return false;
  const busy = db
    .prepare(
      `SELECT 1 FROM deliveries d JOIN bindings b ON b.id=d.binding_id
      WHERE d.id=? AND ` + sessionBusySql('dispatch'),
    )
    .get(del.id);
  const ahead =
    !busy &&
    db
      .prepare(
        `SELECT 1 FROM deliveries d JOIN bindings b ON d.binding_id=b.id
      WHERE b.native_session_key=? AND d.state='queued_not_woken' AND d.attempt_count=0
      AND EXISTS(SELECT 1 FROM rooms r JOIN members m ON m.room_id=r.id
        WHERE r.id=d.room_id AND r.status='active' AND m.member_id=d.target_member_id AND m.paused=0 AND m.left_at IS NULL)
      AND d.rowid<(SELECT rowid FROM deliveries WHERE id=?) AND (?=0 OR
        EXISTS(SELECT 1 FROM delivery_supplements WHERE delivery_id=d.id)) LIMIT 1`,
      )
      .get(key, del.id, parent ? 1 : 0);
  if (!busy && !ahead) return false;
  store.updateDeliveryState(del.id, {
    state: 'queued_not_woken',
    reasonCode: parent ? 'priority_queued' : 'queued',
    errorText: parent ? '优先排队' : '排队中',
  });
  return true;
}

// A local lease wait has no external receipt. Resume only untouched rows,
// never a provider queue entry or an uncertain submission.
export function claimSessionWaiters(store: RoomStore) {
  const db = store.db;
  return store.transaction(() => {
    const now = nowIso();
    db.prepare(
      `DELETE FROM session_leases WHERE (expires_at<=? AND NOT EXISTS(SELECT 1 FROM turn_jobs WHERE delivery_id=holder_id)) OR EXISTS
        (SELECT 1 FROM deliveries WHERE id=session_leases.holder_id AND state='published')`,
    ).run(now);
    const rows = db
      .prepare(
        `SELECT d.id,b.native_session_key FROM deliveries d JOIN bindings b ON b.id=d.binding_id
        LEFT JOIN delivery_supplements s ON s.delivery_id=d.id
        JOIN members m ON m.member_id=d.target_member_id JOIN rooms r ON r.id=d.room_id
        WHERE d.state='queued_not_woken' AND d.attempt_count=0 AND d.native_request_id IS NULL
        AND r.status='active' AND m.paused=0 AND m.left_at IS NULL AND b.status='active'
        AND NOT EXISTS(SELECT 1 FROM session_leases l WHERE l.native_session_key=b.native_session_key)
        AND NOT ` +
          sessionBusySql('wake') +
          `
        ORDER BY (s.delivery_id IS NOT NULL) DESC,d.rowid LIMIT 64`,
      )
      .all();
    const seen = new Set<string>();
    return rows
      .filter((row) => {
        const key = String(row.native_session_key);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((row) => store.updateDeliveryState(String(row.id), { state: 'pending', errorText: null }));
  });
}

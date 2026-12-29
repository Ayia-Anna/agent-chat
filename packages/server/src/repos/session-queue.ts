import type { DeliveryRecord } from '@agent-chat/shared';
import type { RoomStore } from '../store.ts';
import { executionPolicy } from '../adapters/execution.ts';
import { nowIso } from '../store/shared.ts';
import { projectSerialKey } from '../project-serialization.ts';

export function sessionBusySql() {
  return `EXISTS(SELECT 1 FROM deliveries x JOIN bindings xb ON xb.id=x.binding_id
    WHERE xb.native_session_key=b.native_session_key AND x.id<>d.id
    AND x.state IN ('submitting','running','accepted','unknown_submit'))`;
}

// Both dispatch and recovery use the original round position. A later seat in
// a roundtable can be materialized *after* a newer message was already queued.
function heads(store: RoomStore) {
  const db = store.db;
  const serialized = db.prepare('SELECT 1 FROM serialized_projects LIMIT 1').get();
  const groups = new Map<string, string>();
  function group(room: string) {
    if (!serialized) return room;
    if (!groups.has(room)) groups.set(room, projectSerialKey(store, room) ?? room);
    return groups.get(room)!;
  }
  const rooms = new Set<string>();
  const sessions = new Set<string>();
  // Closing a receipt does not end a running worker. Keep its slot until it
  // returns, including across an application restart.
  for (const row of db
    .prepare(
      `
    SELECT d.room_id,b.native_session_key FROM deliveries d JOIN bindings b ON b.id=d.binding_id
    WHERE d.state IN ('submitting','running','accepted','unknown_submit')
       OR (d.state='queued_not_woken' AND d.attempt_count>0)
    UNION ALL
    SELECT d.room_id,b.native_session_key FROM turn_jobs j JOIN deliveries d ON d.id=j.delivery_id
    JOIN bindings b ON b.id=d.binding_id WHERE j.response IS NULL AND d.state='cancelled'
    UNION ALL
    SELECT d.room_id,b.native_session_key FROM closed_turns c JOIN deliveries d ON d.id=c.delivery_id
    JOIN bindings b ON b.id=d.binding_id`,
    )
    .all()) {
    rooms.add(group(String(row.room_id)));
    sessions.add(String(row.native_session_key));
  }
  const rows = db
    .prepare(
      `
    SELECT d.id,d.room_id,d.state,d.binding_id,b.native_session_key,
      p.state IN ('submitting','running','accepted') AND p.binding_id=d.binding_id AND p.room_id=d.room_id
        AND p.target_member_id=d.target_member_id AND p.binding_epoch=d.binding_epoch AS active_parent
    FROM deliveries d JOIN bindings b ON b.id=d.binding_id
    JOIN rounds r ON r.id=d.round_id
    LEFT JOIN round_members seat ON seat.round_id=r.id AND seat.member_id=d.target_member_id
    LEFT JOIN delivery_supplements s ON s.delivery_id=d.id
    LEFT JOIN deliveries p ON p.id=s.parent_id
    JOIN rooms room ON room.id=d.room_id JOIN members m ON m.member_id=d.target_member_id
    WHERE d.state IN ('pending','queued_not_woken') AND d.attempt_count=0 AND d.native_request_id IS NULL
      AND room.status='active' AND m.paused=0 AND m.left_at IS NULL AND b.status='active'
    ORDER BY (s.parent_id IS NOT NULL AND p.state NOT IN ('pending','queued_not_woken')) DESC,
        r.rowid,seat.order_index,d.rowid`,
    )
    .all();
  const ready = new Map<string, string>();
  for (const row of rows) {
    const room = group(String(row.room_id)),
      key = String(row.native_session_key);
    if (row.active_parent) {
      // A worker picks up its own correction. Other adapters deliver the
      // correction to the existing native task, never a different member.
      const binding = store.getBinding(String(row.binding_id));
      if (binding && ['native_queue', 'sidecar_notice'].includes(executionPolicy(binding).steer))
        ready.set(String(row.id), String(row.state));
      continue;
    }
    if (rooms.has(room)) continue;
    rooms.add(room);
    if (sessions.has(key)) continue;
    sessions.add(key);
    ready.set(String(row.id), String(row.state));
  }
  return ready;
}

export function waitForSession(store: RoomStore, del: DeliveryRecord) {
  if (heads(store).has(del.id)) return false;
  const parent = store.db.prepare('SELECT 1 FROM delivery_supplements WHERE delivery_id=?').get(del.id);
  store.updateDeliveryState(del.id, {
    state: 'queued_not_woken',
    reasonCode: parent ? 'priority_queued' : 'queued',
    errorText: parent ? '优先排队' : '排队中',
  });
  return true;
}

export function claimSessionWaiters(store: RoomStore) {
  const db = store.db;
  return store.transaction(() => {
    db.prepare(
      `DELETE FROM session_leases WHERE (expires_at<=? AND NOT EXISTS(SELECT 1 FROM turn_jobs WHERE delivery_id=holder_id)) OR EXISTS
        (SELECT 1 FROM deliveries WHERE id=session_leases.holder_id AND state='published')`,
    ).run(nowIso());
    if (
      !db.prepare("SELECT 1 FROM deliveries WHERE state='queued_not_woken' AND attempt_count=0 LIMIT 1").get()
    )
      return [];
    const lease =
      db.prepare(`SELECT 1 FROM session_leases l JOIN bindings b ON b.native_session_key=l.native_session_key
      JOIN deliveries d ON d.binding_id=b.id WHERE d.id=?`);
    return [...heads(store)]
      .filter(([id, state]) => state === 'queued_not_woken' && !lease.get(id))
      .slice(0, 64)
      .map(([id]) => store.updateDeliveryState(id, { state: 'pending', errorText: null }));
  });
}

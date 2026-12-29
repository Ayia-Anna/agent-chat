import type { RoomStore } from '../store.ts';
import type { SubmitDeliveryInput } from '../adapters/types.ts';

// Called under the same write transaction as the live delivery/permission check.
// Keep the old binding for other rooms and for reconciling earlier turns.
export function bindCodexBranch(
  store: RoomStore,
  input: SubmitDeliveryInput,
  threadId: string,
  title: string,
) {
  const { binding, deliveryId, roomId } = input;
  const { db } = store;
  const d = store.getDelivery(deliveryId);
  // The fork already exists. Keep it during a pause, but let the separate
  // pre-submit check defer the prompt until the room and seat are active.
  if (
    !d ||
    d.roomId !== roomId ||
    d.state !== 'submitting' ||
    d.bindingId !== binding.id ||
    d.bindingEpoch !== binding.bindingEpoch ||
    store.getRoom(roomId)?.status === 'stopped'
  )
    return;
  const seat = store.getMember(d.targetMemberId);
  if (!seat || seat.leftAt || !seat.allowNativeOutput || seat.bindingId !== binding.id) return;
  if (
    !input.nativeOutput ||
    !input.codexProject?.projectId ||
    binding.product !== 'codex' ||
    !store.nativeTarget(d.messageId, seat.memberId) ||
    d.nativeTurnId ||
    d.codexBranch ||
    db.prepare("SELECT 1 FROM bindings WHERE product='codex' AND native_session_id=?").get(threadId)
  )
    throw new RangeError('无法确认可写分支归属');
  const next = store.upsertBinding({
    ...binding,
    id: undefined,
    nativeSessionId: threadId,
    nativeTitle: title,
    origin: 'new_session',
  });
  const copied = db
    .prepare(
      `INSERT INTO codex_session_projects(binding_id,project_id,roots,account_key)
    SELECT ?,project_id,roots,account_key FROM codex_session_projects
    WHERE binding_id=? AND project_id=? AND account_key=?`,
    )
    .run(next.id, binding.id, input.codexProject.projectId, input.codexProject.accountKey);
  if (!copied.changes || !store.acquireSessionLease(next.nativeSessionKey, deliveryId).ok)
    throw new RangeError('无法绑定可写分支');
  store.releaseSessionLease(binding.nativeSessionKey, deliveryId);
  db.prepare(`INSERT INTO session_models SELECT ?,model,effort FROM session_models WHERE binding_id=?`).run(
    next.id,
    binding.id,
  );
  // A private room has one permanent reservation for its original session.
  // Its forks inherit the same history and must also stay in that room.
  db.prepare(
    `INSERT INTO isolated_sessions(native_key,room_id)
    SELECT ?,room_id FROM (
      SELECT room_id FROM private_sessions WHERE native_key=?
      UNION SELECT room_id FROM isolated_sessions WHERE native_key=?
    ) WHERE room_id=?`,
  ).run(next.nativeSessionKey, binding.nativeSessionKey, binding.nativeSessionKey, roomId);
  db.prepare('UPDATE members SET binding_id=?,native_session_key=? WHERE member_id=?').run(
    next.id,
    next.nativeSessionKey,
    seat.memberId,
  );
  db.prepare(
    `UPDATE deliveries SET binding_id=?,binding_epoch=? WHERE target_member_id=? AND binding_id=?
    AND (id=? OR (attempt_count=0 AND state IN ('pending','queued_not_woken','waiting_approval')))`,
  ).run(next.id, next.bindingEpoch, seat.memberId, binding.id, deliveryId);
  db.prepare('INSERT INTO codex_branches VALUES (?,?)').run(deliveryId, binding.id);
  store.emitEvent(roomId, 'member.updated', { member: store.getMember(seat.memberId) });
  return next;
}

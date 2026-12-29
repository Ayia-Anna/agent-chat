import type { RoomStore } from '../store.ts';
export type ChatPolicy = {
  observer?: string;
  summaryCatchup?: boolean;
  inline: boolean;
  relay: boolean;
  models: Record<string, { key: string; standing: boolean }>;
};

export function roundPolicy(this: RoomStore, round: string) {
  const row = this.db.prepare('SELECT policy FROM chat_rounds WHERE round_id=? AND revoked=0').get(round);
  return row ? (JSON.parse(String(row.policy)) as ChatPolicy) : undefined;
}
export function roundRevoked(this: RoomStore, round: string) {
  return !!this.db.prepare('SELECT 1 FROM chat_rounds WHERE round_id=? AND revoked=1').get(round);
}
export function savePolicy(this: RoomStore, id: string, policy: ChatPolicy) {
  this.db.prepare('INSERT INTO chat_rounds(round_id,policy) VALUES (?,?)').run(id, JSON.stringify(policy));
}
export function refundBudget(this: RoomStore, id: string, count = 1) {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('无效的退回额度');
  const result = this.db
    .prepare(
      'UPDATE rooms SET budget_remaining=min(budget_total,budget_remaining+?) WHERE id=? AND budget_remaining<budget_total',
    )
    .run(count, id);
  if (count && result.changes) this.emitEvent(id, 'room.updated', { room: this.getRoom(id) });
}
export function revokeHosting(this: RoomStore, memberId: string, standingOnly = false) {
  const rows = this.db
    .prepare(
      `SELECT c.round_id FROM chat_rounds c, json_each(c.policy,'$.models') m
      WHERE c.revoked=0 AND m.key=? AND (?=0 OR json_extract(m.value,'$.standing')=1)
      AND EXISTS(SELECT 1 FROM rounds r WHERE r.id=c.round_id AND r.status='active')`,
    )
    .all(memberId, standingOnly ? 1 : 0);
  for (const row of rows) {
    this.db.prepare('UPDATE chat_rounds SET revoked=1 WHERE round_id=?').run(row.round_id);
    const room = this.db.prepare('SELECT room_id FROM rounds WHERE id=?').get(row.round_id);
    if (room) this.releaseUnsent(String(room.room_id), { roundId: String(row.round_id) });
    for (const d of this.db
      .prepare(
        `SELECT id FROM deliveries WHERE round_id=? AND
        state IN ('pending','queued_not_woken') AND NOT EXISTS(SELECT 1 FROM sidecar_claims WHERE delivery_id=deliveries.id)`,
      )
      .all(row.round_id))
      this.updateDeliveryState(String(d.id), { state: 'cancelled', errorText: '模型授权已撤销' });
  }
}

export function inlineRound(this: RoomStore, id: string) {
  return !!this.db
    .prepare("SELECT 1 FROM chat_rounds WHERE round_id=? AND json_extract(policy,'$.inline')=1")
    .get(id);
}

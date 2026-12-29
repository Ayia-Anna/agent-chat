import type { RoomStore } from '../store.ts';
import {
  type DeliveryRecord,
  type MessageRecord,
  type ProductId,
  type SpeakerReservation,
} from '@agent-chat/shared';
import { queueReasons } from '../repos/session-queue.ts';
import { attachments } from '../attachments.ts';
import { deliverySelect, mapDelivery } from './delivery-row.ts';
// ==================== Messages & Deliveries ====================

export function deliveryMap(this: RoomStore, roomId: string, ids: string[]) {
  const delRows = this.db
    .prepare(
      `${deliverySelect} WHERE d.room_id = ? AND d.message_id IN (SELECT value FROM json_each(?))
         ORDER BY d.created_at ASC,d.rowid ASC`,
    )
    .all(roomId, JSON.stringify(ids)) as Array<Record<string, unknown>>;

  const queued = delRows
    .filter((d) => d.state === 'queued_not_woken' && d.attempt_count === 0)
    .map((d) => String(d.id));
  const reasons = queued.length ? queueReasons(this, roomId, queued) : undefined;
  const deliveriesByMsg = new Map<string, DeliveryRecord[]>();
  for (const d of delRows) {
    const msgId = String(d.message_id);
    const list = deliveriesByMsg.get(msgId) ?? [];
    const delivery = mapDelivery(d);
    const reason = reasons?.get(delivery.id);
    if (reason) Object.assign(delivery, reason);
    list.push(delivery);
    deliveriesByMsg.set(msgId, list);
  }

  return deliveriesByMsg;
}

// Reservations are read-only timeline data. A synthetic delivery would make
// an unsent seat eligible for retries, reviews and scheduler work.
export function reservationMap(this: RoomStore, roomId: string, ids: string[]) {
  const result = new Map<string, SpeakerReservation[]>();
  if (!ids.length) return result;
  const rows = this.db
    .prepare(
      `
    SELECT m.id, rm.member_id, rm.order_index, rm.status, s.display_name
    FROM messages m JOIN rounds r ON r.snapshot_seq=m.seq AND r.room_id=m.room_id
    JOIN round_members rm ON rm.round_id=r.id
    JOIN members s ON s.member_id=rm.member_id AND s.room_id=m.room_id
    WHERE m.room_id=? AND m.id IN (SELECT value FROM json_each(?))
      AND ((r.id=m.round_id AND r.mode IN ('roundtable','debate') AND rm.status IN ('reserved','released'))
        OR (r.mode='mention' AND rm.status='budget_exhausted'))
      AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id=m.id AND d.target_member_id=rm.member_id)
    ORDER BY rm.order_index`,
    )
    .all(roomId, JSON.stringify(ids));
  for (const r of rows) {
    const id = String(r.id);
    const seats = result.get(id) ?? [];
    seats.push({
      memberId: String(r.member_id),
      displayName: String(r.display_name),
      order: Number(r.order_index),
      status:
        r.status === 'budget_exhausted'
          ? 'budget_exhausted'
          : r.status === 'reserved'
            ? 'reserved'
            : 'released',
    });
    result.set(id, seats);
  }
  return result;
}

export function listMessages(
  this: RoomStore,
  roomId: string,
  viewerMemberId?: string,
  onlyId?: string,
  page?: { beforeSeq?: number; afterSeq?: number; limit: number },
): MessageRecord[] {
  const forward = page?.afterSeq !== undefined;
  const rows = onlyId
    ? this.db.prepare('SELECT * FROM messages WHERE id=? AND room_id=?').all(onlyId, roomId)
    : page
      ? forward
        ? this.db
            .prepare('SELECT * FROM messages WHERE room_id=? AND seq>? ORDER BY seq LIMIT ?')
            .all(roomId, page.afterSeq!, page.limit)
        : this.db
            .prepare('SELECT * FROM messages WHERE room_id=? AND seq<? ORDER BY seq DESC LIMIT ?')
            .all(roomId, page.beforeSeq ?? Number.MAX_SAFE_INTEGER, page.limit)
            .reverse()
      : this.db.prepare('SELECT * FROM messages WHERE room_id=? ORDER BY seq').all(roomId);
  if (!rows.length) return [];
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const parents = [
    ...new Set(rows.map((r) => String(r.reply_to_message_id ?? '')).filter((id) => id && !byId.has(id))),
  ];
  if (parents.length) {
    const refs = this.db
      .prepare(
        'SELECT id,seq,from_display_name,from_avatar_color,visible_to_json,substr(text,1,512) AS text FROM messages WHERE room_id=? AND id IN (SELECT value FROM json_each(?))',
      )
      .all(roomId, JSON.stringify(parents));
    for (const parent of refs) byId.set(String(parent.id), parent);
  }
  const tails = this.db
    .prepare(
      `
      SELECT m.member_id, b.session_tail FROM members m JOIN bindings b ON b.id=m.binding_id
      WHERE m.room_id=? ${onlyId ? 'AND m.member_id=?' : ''}
    `,
    )
    .all(...(onlyId ? [roomId, String(rows[0]?.from_member_id)] : [roomId]));
  const tailByMember = new Map(tails.map((row) => [String(row.member_id), String(row.session_tail)]));

  const files = attachments(
    this.db,
    rows.map((row) => String(row.id)),
  );
  const deliveriesByMsg = this.deliveryMap(
    roomId,
    rows.map((row) => String(row.id)),
  );

  const out: MessageRecord[] = [];
  for (const r of rows) {
    const visibleTo = JSON.parse(String(r.visible_to_json)) as string[];
    if (viewerMemberId && !visibleTo.includes(viewerMemberId)) continue;

    const replyId = (r.reply_to_message_id as string | null) ?? null;
    let replyPreview: MessageRecord['replyToPreview'] = null;
    if (replyId && byId.has(replyId)) {
      const ref = byId.get(replyId)!;
      const refVisible = JSON.parse(String(ref.visible_to_json)) as string[];
      if (!viewerMemberId || refVisible.includes(viewerMemberId)) {
        replyPreview = {
          seq: Number(ref.seq),
          fromDisplayName: String(ref.from_display_name),
          fromAvatarColor: String(ref.from_avatar_color),
          excerpt: String(ref.text).replace(/\s+/g, ' ').slice(0, 120),
        };
      }
    }

    out.push({
      id: String(r.id),
      roomId: String(r.room_id),
      seq: Number(r.seq),
      topicId: (r.topic_id as string | null) ?? null,
      roundId: (r.round_id as string | null) ?? null,
      fromMemberId: String(r.from_member_id),
      fromDisplayName: String(r.from_display_name),
      fromProduct: String(r.from_product) as ProductId | 'human',
      fromAvatarColor: String(r.from_avatar_color),
      fromSessionTail: tailByMember.get(String(r.from_member_id)),
      visibleTo,
      audience: r.audience as MessageRecord['audience'],
      mentions: JSON.parse(String(r.mentions_json)),
      responders: JSON.parse(String(r.responders_json)) as string[],
      replyToMessageId: replyId,
      replyToPreview: replyPreview,
      kind: String(r.kind) as MessageRecord['kind'],
      text: String(r.text),
      references: JSON.parse(String(r.references_json)) as string[],
      sourceDeliveryId: (r.source_delivery_id as string | null) ?? null,
      createdAt: String(r.created_at),
      attachments: files.get(String(r.id)),
      deliveries: deliveriesByMsg.get(String(r.id)) ?? [],
    });
  }
  const incomplete = out.filter((m) => m.responders.length > (m.deliveries?.length ?? 0));
  const reservations = this.reservationMap(
    roomId,
    incomplete.map((m) => m.id),
  );
  for (const m of incomplete) m.reservations = reservations.get(m.id);
  return out;
}

export function getMessage(this: RoomStore, messageId: string): MessageRecord | null {
  const row = this.db.prepare('SELECT room_id FROM messages WHERE id = ?').get(messageId) as
    { room_id: string } | undefined;
  if (!row) return null;
  return this.listMessages(row.room_id, undefined, messageId)[0] ?? null;
}

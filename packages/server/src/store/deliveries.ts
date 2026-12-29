import type { RoomStore } from '../store.ts';
import {
  type DeliveryRecord,
  type DeliveryState,
  type MessageRecord,
  type RoomMemberRecord,
} from '@agent-chat/shared';
import { mentionName, parseMentions } from '@agent-chat/shared/targets';
import { projectReply } from '../native-exports.ts';
import { attach, decodeFiles, type DecodedFile } from '../attachments.ts';
import { uid, nowIso } from './shared.ts';
import { deliverySelect, mapDelivery } from './delivery-row.ts';
export function getDelivery(
  this: RoomStore,
  deliveryId: string,
): (DeliveryRecord & { envelopeText: string | null }) | null {
  const row = this.db.prepare(`${deliverySelect} WHERE d.id = ?`).get(deliveryId) as
    Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    ...mapDelivery(row),
    envelopeText: (row.envelope_text as string | null) ?? null,
  };
}

// Only new reservations are marked reserved. Never credit legacy rows on upgrade.
export function releaseUnsent(
  this: RoomStore,
  roomId: string,
  filter: { memberId?: string; roundId?: string; topicId?: string } = {},
) {
  const result = this.db
    .prepare(
      `UPDATE round_members AS m SET status='released'
      WHERE m.status='reserved' AND (? IS NULL OR m.member_id=?) AND (? IS NULL OR m.round_id=?)
      AND m.round_id IN (SELECT id FROM rounds WHERE room_id=? AND (? IS NULL OR topic_id=?))
      AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.round_id=m.round_id AND d.target_member_id=m.member_id
        AND (d.attempt_count>0 OR d.state<>'cancelled'))`,
    )
    .run(
      filter.memberId ?? null,
      filter.memberId ?? null,
      filter.roundId ?? null,
      filter.roundId ?? null,
      roomId,
      filter.topicId ?? null,
      filter.topicId ?? null,
    );
  if (result.changes) this.refundBudget(roomId, Number(result.changes));
}

// Responses and recovery can skip intermediate notifications. Terminal rows
// are immutable, except for deliberately retaining a late candidate for review.
const replies: DeliveryState[] = ['candidate', 'published', 'ambiguous', 'failed', 'cancelled'];
const inFlight: DeliveryState[] = [...replies, 'accepted', 'running', 'unknown_submit', 'queued_not_woken'];
const transitions: Record<DeliveryState, DeliveryState[]> = {
  recorded: ['pending', 'cancelled', 'failed'],
  pending: ['submitting', 'waiting_approval', ...inFlight],
  waiting_approval: ['pending', 'cancelled', 'failed'],
  submitting: ['pending', ...inFlight],
  queued_not_woken: ['pending', 'submitting', ...inFlight],
  accepted: inFlight,
  running: inFlight,
  unknown_submit: inFlight,
  ambiguous: [...replies, 'unknown_submit'],
  candidate: replies,
  failed: [],
  cancelled: [],
  published: [],
};

export function updateDeliveryState(
  this: RoomStore,
  deliveryId: string,
  patch: {
    state: DeliveryState;
    reasonCode?: DeliveryRecord['reasonCode'];
    resetUnsent?: boolean;
    refundRejected?: boolean;
    nativeRequestId?: string | null;
    nativeTurnId?: string | null;
    candidateText?: string | null;
    errorText?: string | null;
    incrementAttempt?: boolean;
  },
): DeliveryRecord | null {
  const ts = nowIso();
  return this.transaction(() => {
    const cur = this.getDelivery(deliveryId);
    if (!cur) return null;
    if (!transitions[cur.state].length) return cur;
    if (cur.state !== patch.state && !transitions[cur.state].includes(patch.state))
      throw new RangeError(`无效投递状态变更 ` + cur.state + ' → ' + patch.state);
    if (patch.resetUnsent) {
      if (
        cur.state !== 'submitting' ||
        cur.nativeTurnId ||
        cur.attemptCount !== 1 ||
        !['pending', 'queued_not_woken'].includes(patch.state)
      )
        throw new RangeError('不能重置已投递的请求');
      this.db
        .prepare(
          "UPDATE round_members SET status='reserved' WHERE round_id=? AND member_id=? AND status='attempted'",
        )
        .run(cur.roundId, cur.targetMemberId);
    }
    const attempt = patch.resetUnsent ? 0 : cur.attemptCount + (patch.incrementAttempt ? 1 : 0);
    const same = patch.state === cur.state;
    const reason = patch.reasonCode === undefined ? (same ? cur.reasonCode : null) : patch.reasonCode;
    this.db
      .prepare(
        `UPDATE deliveries
           SET state = ?, native_request_id = ?, native_turn_id = ?, attempt_count = ?,
               candidate_text = ?, error_text = ?, reason_code=?, updated_at = ?
           WHERE id = ?`,
      )
      .run(
        patch.state,
        patch.nativeRequestId !== undefined ? patch.nativeRequestId : cur.nativeRequestId,
        patch.nativeTurnId !== undefined ? patch.nativeTurnId : cur.nativeTurnId,
        attempt,
        patch.candidateText !== undefined ? patch.candidateText : cur.candidateText,
        patch.errorText !== undefined ? patch.errorText : same ? cur.errorText : null,
        reason ?? null,
        ts,
        deliveryId,
      );
    if (patch.state === 'cancelled' && reason !== 'owner_closed') {
      this.db
        .prepare(
          `UPDATE turn_jobs SET cancel_requested_at=COALESCE(cancel_requested_at,?)
        WHERE delivery_id=? AND response IS NULL`,
        )
        .run(ts, deliveryId);
    }
    if (
      (patch.state === 'published' && (reason === 'merged' || reason === 'supplemented')) ||
      (patch.refundRejected && patch.state === 'failed' && cur.state === 'submitting')
    ) {
      if (
        this.db
          .prepare(
            `UPDATE round_members SET status='released'
        WHERE round_id=? AND member_id=? AND status IN ('reserved','attempted')`,
          )
          .run(cur.roundId, cur.targetMemberId).changes
      )
        this.refundBudget(cur.roomId);
    }
    // First local Sidecar enqueue does not imply a host call. Once claimed or
    // manually read, cancellation cannot prove that the model did not run.
    if (
      patch.state === 'cancelled' &&
      attempt === 1 &&
      cur.state === 'queued_not_woken' &&
      cur.nativeRequestId === cur.id &&
      this.db
        .prepare(
          `SELECT 1 FROM bindings WHERE id=? AND product='antigravity' AND is_demo=0
          AND NOT EXISTS(SELECT 1 FROM sidecar_claims WHERE delivery_id=?)
          AND NOT EXISTS(SELECT 1 FROM reply_challenges WHERE delivery_id=?)`,
        )
        .get(cur.bindingId, cur.id, cur.id)
    ) {
      const credited = this.db
        .prepare(
          `UPDATE round_members SET status='released'
          WHERE round_id=? AND member_id=? AND status='attempted'`,
        )
        .run(cur.roundId, cur.targetMemberId);
      if (credited.changes) this.refundBudget(cur.roomId);
    }
    if (patch.state === 'cancelled' && !attempt)
      this.releaseUnsent(cur.roomId, { memberId: cur.targetMemberId, roundId: cur.roundId });
    if (patch.incrementAttempt)
      this.db
        .prepare(
          "UPDATE round_members SET status='attempted' WHERE round_id=? AND member_id=? AND status='reserved'",
        )
        .run(cur.roundId, cur.targetMemberId);
    const updated = this.getDelivery(deliveryId)!;
    this.emitEvent(updated.roomId, 'delivery.updated', { delivery: updated });
    return updated;
  });
}

/**
 * Atomically publish an answer for a delivery ONCE (Section 09, T08).
 * Enforces:
 * - target member is still active in the room (not left)
 * - binding epoch matches (no stale epoch responses after unbind/rejoin, T10/T22)
 * - room is not stopped
 * - unique `source_delivery_id` so racing MCP reply + Stop hook can NEVER double-publish!
 */
export function publishDeliveryReply(
  this: RoomStore,
  deliveryId: string,
  text: string,
  references: string[] = [],
  uploads?: unknown,
  controls?: { pass: boolean; quoteSeq?: number; omitMention: boolean },
  filePaths?: string[],
  historyOnly = false,
): { ok: boolean; duplicate?: boolean; message?: MessageRecord; error?: string } {
  const ts = nowIso();
  return this.transaction(() => {
    const del = this.getDelivery(deliveryId);
    if (!del) return { ok: false, error: '投递记录不存在' };

    // Already published? Idempotent dedup
    const existingMsg = this.db
      .prepare('SELECT id FROM messages WHERE source_delivery_id = ?')
      .get(deliveryId) as { id: string } | undefined;
    if (existingMsg) {
      return { ok: true, duplicate: true, message: this.getMessage(existingMsg.id)! };
    }

    const member = this.getMember(del.targetMemberId);
    const exportAllowed = member?.allowExports !== false;
    let files: DecodedFile[] = decodeFiles(exportAllowed ? uploads : undefined);
    if (!exportAllowed && Array.isArray(uploads) && uploads.length)
      text = (text === '[附件]' ? '' : text) + '[本群已禁用附件回传]';
    if (!text.trim() && (files.length || filePaths?.length)) text = '[附件]';
    if (controls?.pass) text = '<ac-pass/>';
    if (!text.trim() || del.state === 'failed' || del.state === 'published')
      return { ok: false, error: '无效的投递回复' };
    if (del.state === 'waiting_approval') return { ok: false, error: '尚未批准' };
    if (del.state === 'cancelled') {
      if (
        (del.reasonCode === 'owner_stopped' || del.reasonCode === 'topic_expired') &&
        !del.candidateText &&
        del.review !== 'closed'
      ) {
        this.db
          .prepare('UPDATE deliveries SET candidate_text=?,updated_at=? WHERE id=?')
          .run(text, ts, deliveryId);
        this.emitEvent(del.roomId, 'delivery.updated', { delivery: this.getDelivery(deliveryId)! });
      }
      return { ok: false, error: '投递已取消，迟到回复不会自动发布' };
    }

    const room = this.getRoom(del.roomId);
    if (!room || room.status === 'stopped') {
      this.updateDeliveryState(deliveryId, {
        state: 'ambiguous',
        reasonCode: 'late_reply',
        candidateText: text,
        errorText: 'room_stopped_late_reply',
      });
      return { ok: false, error: '房间已停止，请点击原消息下的成员状态核对迟到回复' };
    }

    if (!member || member.leftAt) {
      this.updateDeliveryState(deliveryId, {
        state: 'cancelled',
        reasonCode: 'member_left_late',
        candidateText: text,
        errorText: 'member_left_late_reply',
      });
      return { ok: false, error: '该成员已离群，迟到回复不可转交给其他成员' };
    }

    if (member.paused) {
      this.updateDeliveryState(deliveryId, {
        state: 'ambiguous',
        candidateText: text,
        errorText: '成员暂停时收到回复，等待房主核对',
      });
      return { ok: false, error: '成员已暂停，未自动发布' };
    }
    const binding = this.getBinding(del.bindingId);
    if (!binding || binding.status !== 'active' || binding.bindingEpoch !== del.bindingEpoch) {
      this.updateDeliveryState(deliveryId, {
        state: 'cancelled',
        reasonCode: 'stale_binding',
        candidateText: text,
        errorText: 'stale_binding_epoch',
      });
      return { ok: false, error: '绑定代次已失效，拒绝旧代次响应' };
    }

    const origMsg = this.getMessage(del.messageId);
    const topic = this.db
      .prepare('SELECT schedule_epoch,deadline_at FROM topics WHERE id = ?')
      .get(origMsg?.topicId ?? null);
    if (!origMsg || !topic || Number(topic.schedule_epoch) !== del.scheduleEpoch) {
      return { ok: false, error: '轮次已失效' };
    }
    if (topic.deadline_at && String(topic.deadline_at) <= ts) {
      this.updateDeliveryState(deliveryId, {
        state: 'ambiguous',
        candidateText: text,
        reasonCode: 'topic_expired',
        errorText: 'topic_expired',
      });
      return { ok: false, error: '已超时，等待人工核对' };
    }
    const visibleTo = origMsg.visibleTo;
    for (const ref of new Set(references)) {
      if (ref === origMsg.id) continue;
      const cited = this.getMessage(ref);
      if (
        !cited ||
        cited.roomId !== del.roomId ||
        cited.seq < member.visibleFromSeq ||
        !visibleTo.every((id) => cited.visibleTo.includes(id))
      ) {
        return { ok: false, error: '引用超出本轮可见范围' };
      }
    }
    const project =
      exportAllowed &&
      member.allowNativeOutput &&
      !binding.isDemo &&
      this.nativeTarget(del.messageId, member.memberId)
        ? binding
        : undefined;
    ({ text, files } = projectReply(this.db, project, text, files, filePaths));
    const inline = this.inlineRound(del.roundId);
    if (controls && !inline) return { ok: false, error: '当前投递不支持结构化群聊控制' };
    if (controls?.pass && files.length) return { ok: false, error: '有附件时不能跳过' };
    if (inline && (controls ? controls.pass : text.trim() === '<ac-pass/>') && !files.length) {
      this.updateDeliveryState(del.id, {
        state: 'cancelled',
        reasonCode: 'passed',
        errorText: '选择不发言',
        candidateText: null,
      });
      return { ok: true };
    }
    // A directive is valid only on the assigned manager's answer to the owner's own message.
    const grant = this.db
      .prepare('DELETE FROM manager_requests WHERE message_id=? AND member_id=? RETURNING message_id')
      .get(origMsg.id, member.memberId);
    const match =
      grant && member.isManager && member.toolScope === 'collaborate' && !member.paused
        ? /(?:^|\n)<ac-dispatch mode="(independent|roundtable)" to="(seat_[a-f0-9]+(?:,seat_[a-f0-9]+)*)">([\s\S]{1,4000}?)<\/ac-dispatch>\s*$/.exec(
            text,
          )
        : null;
    const delegation = match
      ? { mode: match[1], ids: match[2].split(','), question: match[3].trim() }
      : undefined;
    if (match) text = text.slice(0, match.index).trim() || '已提交派单请求';
    let autoAuthor: RoomMemberRecord | undefined;
    let quoted: MessageRecord | null = inline
      ? references.length
        ? (this.getMessage(references[0]) ?? null)
        : null
      : origMsg;
    // Text-only adapters and MCP share room-local sequence numbers. Never
    // expose or silently substitute another source for an unavailable quote.
    const choice =
      inline && !controls && /^\s*<ac-(no-quote|quote(?: seq="([1-9]\d{0,14})")?)\/>\s*(?=\S)/.exec(text);
    if (choice) {
      text = text.slice(choice[0].length);
      quoted = choice[1] === 'quote' ? origMsg : null;
      references = [];
    }
    const quoteSeq = controls?.quoteSeq ?? (choice && choice[2] ? Number(choice[2]) : undefined);
    if (quoteSeq) {
      const row = this.db
        .prepare(
          'SELECT id FROM messages WHERE room_id=? AND seq>=? AND seq=? AND (seq<=? OR (round_id=? AND source_delivery_id IS NOT NULL AND created_at<=?))',
        )
        .get(del.roomId, member.visibleFromSeq, quoteSeq, origMsg.seq, del.roundId, del.createdAt);
      const source = row && this.getMessage(String(row.id));
      if (source && visibleTo.every((id) => source.visibleTo.includes(id))) {
        quoted = source;
        references = [source.id];
      } else if (controls) return { ok: false, error: '引用不可用' };
    }
    if (inline && text !== '[附件]' && !match) {
      // Quoting defaults to addressing the author. A model may opt out or
      // address a different member explicitly. Never address a reused nickname.
      const author = quoted && this.getMember(quoted.fromMemberId);
      if (!controls && text.startsWith('<ac-no-mention/>') && text.slice('<ac-no-mention/>'.length).trim())
        text = text.slice('<ac-no-mention/>'.length).trimStart();
      else if (!controls?.omitMention && author && !author.leftAt && !text.trimStart().startsWith('@')) {
        const roster = this.listMembers(del.roomId, false);
        const alreadyAddressed = parseMentions(text, roster).some((t) => t.memberId === author.memberId);
        const name = mentionName(author, roster);
        const prefix = '@' + name + ' ';
        if (!alreadyAddressed && text.length + prefix.length <= 64000) {
          text = prefix + text;
          autoAuthor = author;
        }
      }
    }
    const nextSeq = this.getLatestSeq(del.roomId) + 1;
    const msgId = uid('msg');

    this.db
      .prepare(
        `INSERT INTO messages (
            id, room_id, seq, topic_id, round_id, from_member_id, from_display_name,
            from_product, from_avatar_color, visible_to_json, responders_json,
            reply_to_message_id, kind, text, references_json, source_delivery_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 'answer', ?, ?, ?, ?)`,
      )
      .run(
        msgId,
        del.roomId,
        nextSeq,
        origMsg?.topicId ?? room.activeTopicId,
        del.roundId,
        member.memberId,
        member.displayName,
        member.product,
        member.avatarColor,
        JSON.stringify(visibleTo),
        quoted?.id ?? null,
        text,
        JSON.stringify(references.length ? references : quoted ? [del.messageId] : []),
        deliveryId,
        ts,
      );

    if (inline) {
      const tokens = parseMentions(text, this.listMembers(del.roomId, false));
      if (autoAuthor && tokens[0]?.start === 0) tokens[0].automatic = true;
      this.db.prepare('UPDATE messages SET mentions_json=? WHERE id=?').run(JSON.stringify(tokens), msgId);
    }
    attach(this.db, msgId, files);
    const message = this.getMessage(msgId)!;
    this.emitEvent(del.roomId, 'message.created', {
      message,
      delegation,
      historyOnly: historyOnly || del.reasonCode === 'legacy_final_review',
    });
    this.updateDeliveryState(deliveryId, { state: 'published', candidateText: text, errorText: null });
    return { ok: true, message };
  });
}

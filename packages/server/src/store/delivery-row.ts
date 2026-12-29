import { type DeliveryRecord, type DeliveryState, type ProductId } from '@agent-chat/shared';
export const deliverySelect = `SELECT d.*, v.outcome AS review_outcome,
    CASE WHEN d.reason_code='owner_closed' THEN
      CASE WHEN EXISTS(SELECT 1 FROM closed_turns WHERE delivery_id=d.id) THEN 'host'
           WHEN EXISTS(SELECT 1 FROM turn_jobs WHERE delivery_id=d.id AND response IS NULL) THEN 'worker'
      END END AS awaiting_native_exit,
    (SELECT group_concat(thread_id,', ') FROM pending_codex_forks WHERE delivery_id=d.id) AS pending_forks,
    EXISTS(SELECT 1 FROM codex_branches WHERE delivery_id=d.id) AS codex_branch,
    EXISTS(SELECT 1 FROM reply_challenges c WHERE c.delivery_id=d.id) AS recipient_read,
    m.display_name AS target_display_name, m.product AS target_product, b.session_tail AS target_session_tail
  FROM deliveries d
  LEFT JOIN members m ON m.member_id = d.target_member_id
  LEFT JOIN bindings b ON b.id = d.binding_id
  LEFT JOIN reviews v ON v.delivery_id = d.id`;

function reviewState(r: Record<string, unknown>): DeliveryRecord['review'] {
  if (r.review_outcome === 'adopt') return 'adopted';
  if (r.review_outcome === 'close') return 'closed';
  switch (r.state) {
    case 'pending':
    case 'running':
    case 'accepted':
    case 'queued_not_woken':
      return 'waiting';
    case 'unknown_submit':
    case 'ambiguous':
    case 'failed':
    case 'candidate':
      return 'check';
    case 'cancelled':
      if (r.candidate_text || r.reason_code === 'topic_expired') return 'check';
  }
}

export function mapDelivery(r: Record<string, unknown>): DeliveryRecord {
  return {
    id: String(r.id),
    awaitingNativeExit: (r.awaiting_native_exit as DeliveryRecord['awaitingNativeExit']) ?? undefined,
    pendingForks: r.pending_forks ? String(r.pending_forks) : undefined,
    codexBranch: Boolean(r.codex_branch) || undefined,
    messageId: String(r.message_id),
    roomId: String(r.room_id),
    roundId: String(r.round_id),
    targetMemberId: String(r.target_member_id),
    targetDisplayName: r.target_display_name ? String(r.target_display_name) : undefined,
    targetProduct: r.target_product ? (String(r.target_product) as ProductId | 'human') : undefined,
    targetSessionTail: r.target_session_tail ? String(r.target_session_tail) : undefined,
    bindingId: String(r.binding_id),
    bindingEpoch: Number(r.binding_epoch),
    scheduleEpoch: Number(r.schedule_epoch),
    reasonCode: (r.reason_code as DeliveryRecord['reasonCode']) ?? null,
    state: String(r.state) as DeliveryState,
    recipientRead: Boolean(r.recipient_read),
    review: reviewState(r),
    nativeRequestId: (r.native_request_id as string | null) ?? null,
    nativeTurnId: (r.native_turn_id as string | null) ?? null,
    attemptCount: Number(r.attempt_count),
    candidateText: (r.candidate_text as string | null) ?? null,
    errorText:
      r.state === 'published' && r.reason_code !== 'supplemented' && r.reason_code !== 'merged'
        ? null
        : ((r.error_text as string | null) ?? null),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

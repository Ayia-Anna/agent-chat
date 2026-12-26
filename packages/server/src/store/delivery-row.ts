import { type DeliveryRecord, type DeliveryState, type ProductId } from '@agent-chat/shared';
export function mapDelivery(r: Record<string, unknown>): DeliveryRecord {
  return {
    id: String(r.id),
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
    state: String(r.state) as DeliveryState,
    nativeRequestId: (r.native_request_id as string | null) ?? null,
    nativeTurnId: (r.native_turn_id as string | null) ?? null,
    attemptCount: Number(r.attempt_count),
    candidateText: (r.candidate_text as string | null) ?? null,
    errorText: r.state === 'published' ? null : ((r.error_text as string | null) ?? null),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

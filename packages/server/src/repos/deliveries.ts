import type { BindingRecord, RoomMemberRecord } from '@agent-chat/shared';
import type { RoomStore } from '../store.ts';

type Pending = {
  id: string;
  messageId: string;
  roundId: string;
  target: RoomMemberRecord;
  binding: BindingRecord;
  scheduleEpoch: number;
  envelope: { envelopeText: string; sentSeqs?: number[] };
};

// Called inside the room transaction after capacity is reserved.
export function reserveDelivery(store: RoomStore, row: Pending) {
  const { id, messageId, roundId, target, binding, scheduleEpoch, envelope } = row;
  const ts = new Date().toISOString();
  if (target.bindingId !== binding.id) throw Error('投递目标与绑定不一致');
  store.db
    .prepare(
      `INSERT INTO deliveries(
    id,message_id,room_id,round_id,target_member_id,binding_id,binding_epoch,
    schedule_epoch,state,attempt_count,envelope_text,created_at,updated_at
  ) VALUES (?,?,?,?,?,?,?,?,'pending',0,?,?,?)`,
    )
    .run(
      id,
      messageId,
      target.roomId,
      roundId,
      target.memberId,
      binding.id,
      binding.bindingEpoch,
      scheduleEpoch,
      envelope.envelopeText,
      ts,
      ts,
    );
  if (envelope.sentSeqs)
    store.db
      .prepare('INSERT INTO context_sent(delivery_id,seqs) VALUES (?,?)')
      .run(id, JSON.stringify(envelope.sentSeqs));
  return store.getDelivery(id)!;
}

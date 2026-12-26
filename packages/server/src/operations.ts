import type { RoomStore } from './store.ts';

export function roomOperations(store: RoomStore, id: string, roundId: string | null) {
  const issues = store.db
    .prepare(
      `SELECT d.id,d.state,
          CASE WHEN d.state='accepted' AND EXISTS(SELECT 1 FROM reply_challenges c WHERE c.delivery_id=d.id)
            THEN '原会话已读取消息，尚未收到回复或不发言回执。请先核对原会话，避免重复发送。'
            ELSE d.error_text END AS reason,d.candidate_text AS candidate,
          m.display_name AS name,q.seq,substr(q.text,1,160) AS question FROM deliveries d
          JOIN members m ON m.member_id=d.target_member_id JOIN messages q ON q.id=d.message_id
          WHERE d.room_id=? AND NOT EXISTS(SELECT 1 FROM reviews v WHERE v.delivery_id=d.id)
          AND (d.state IN ('unknown_submit','ambiguous','failed','candidate')
            OR (d.state='cancelled' AND (d.candidate_text IS NOT NULL OR d.error_text IN ('topic_expired','stopped_by_user')))
            OR (d.state IN ('pending','running','accepted','queued_not_woken') AND julianday('now')-julianday(d.updated_at)>1.0/1440))
          ORDER BY q.seq DESC LIMIT 100`,
    )
    .all(id);
  const rounds = store.db
    .prepare(
      `SELECT r.id,r.status,t.deadline_at AS deadline,q.seq,q.id AS question
          FROM rounds r JOIN topics t ON t.id=r.topic_id JOIN messages q ON q.id=COALESCE(
            (SELECT d.message_id FROM deliveries d WHERE d.round_id=r.id ORDER BY d.rowid LIMIT 1),
            (SELECT first.id FROM messages first WHERE first.round_id=r.id AND first.source_delivery_id IS NULL))
          WHERE r.room_id=? AND r.mode<>'post_only' ORDER BY q.seq DESC LIMIT 50`,
    )
    .all(id);
  const round = rounds.find((row) => row.id === roundId) ?? rounds[0];
  const seats = round
    ? store.db
        .prepare(
          `SELECT m.display_name AS name,b.session_tail AS tail,CASE WHEN rm.status='released' THEN 'cancelled' ELSE d.state END AS state,a.id,a.seq,a.text
          FROM round_members rm JOIN members m ON m.member_id=rm.member_id LEFT JOIN bindings b ON b.id=m.binding_id
          LEFT JOIN deliveries d ON d.round_id=rm.round_id AND d.target_member_id=rm.member_id
          LEFT JOIN messages a ON a.source_delivery_id=d.id WHERE rm.round_id=? ORDER BY rm.order_index`,
        )
        .all(round.id)
    : [];
  if (round && round.status === 'active' && seats.length) {
    if (seats.every((s) => s.state === 'published')) round.status = 'complete';
    else if (
      seats.some((s) => s.state === 'cancelled' || s.state === 'failed') &&
      seats.every((s) => !s.state || ['published', 'cancelled', 'failed'].includes(String(s.state)))
    )
      round.status = 'incomplete';
  }
  return { issues, round, seats, history: rounds.map(({ id, seq }) => ({ id, seq })) };
}

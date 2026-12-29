import type { DatabaseSync } from 'node:sqlite';
import type { DeliveryReason } from '@agent-chat/shared';

// Historical wire values belong here only. New transitions pass reasonCode explicitly.
const legacy: Record<string, DeliveryReason> = {
  选择不发言: 'passed',
  人工结束等待: 'owner_closed',
  stopped_by_user: 'owner_stopped',
  topic_expired: 'topic_expired',
  member_left_room: 'member_left',
  pre_submit_guard_failed: 'guard_failed',
  recovered_after_crash_needs_reconcile: 'crash_recovered',
  '超过 30 分钟未确认原会话回答，请核对原会话': 'legacy_timeout',
  '没有唯一且完整的 Codex 最终回答': 'legacy_final_review',
  '已入队，Codex 本机 daemon 未启动。请恢复原线程，无需重新发送。': 'daemon_unavailable',
  排队中: 'queued',
  优先排队: 'priority_queued',
  正在补充: 'supplementing',
  已补充: 'supplemented',
  已合并: 'merged',
  room_stopped_late_reply: 'late_reply',
  member_left_late_reply: 'member_left_late',
  stale_binding_epoch: 'stale_binding',
};
export function migrateDeliveryReasons(db: DatabaseSync) {
  db.exec(`UPDATE deliveries SET reason_code='pending_tool_review' WHERE state='ambiguous'
    AND error_text IS NULL AND reason_code IS NULL AND native_request_id='msg_'||id`);
  const cases = Object.keys(legacy)
    .map(() => 'WHEN ? THEN ?')
    .join(' ');
  db.prepare(
    `UPDATE deliveries SET reason_code=CASE WHEN error_text LIKE '原生产物权限已撤销%'
    THEN 'permission_revoked' ELSE CASE error_text ` +
      cases +
      ` END END
    WHERE error_text IS NOT NULL AND reason_code IS NULL`,
  ).run(...Object.entries(legacy).flat());
}

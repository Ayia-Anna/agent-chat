import type { RoomStore } from '../store.ts';
import { type ProductId } from '@agent-chat/shared';
import crypto from 'node:crypto';
import { uid, nowIso } from './shared.ts';
// ==================== Artifacts, Leases, Hook Evidence, Connectors ====================

export function createArtifact(
  this: RoomStore,
  roomId: string,
  allowedMembers: string[],
  title: string,
  content: string,
): string {
  const id = uid('art');
  const ts = nowIso();
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  this.db
    .prepare(
      'INSERT INTO artifacts (id, room_id, allowed_members_json, title, content, version, expires_at, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    )
    .run(id, roomId, JSON.stringify(allowedMembers), title, content, expiresAt, ts);
  return id;
}

export function readArtifact(
  this: RoomStore,
  artifactId: string,
  requesterMemberId: string,
): { ok: boolean; content?: string; error?: string } {
  const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(artifactId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return { ok: false, error: '资源不存在' };
  if (row.expires_at && Date.now() > Date.parse(String(row.expires_at))) {
    return { ok: false, error: '资源已过期' };
  }
  const member = this.getMember(requesterMemberId);
  if (
    !member ||
    member.roomId !== row.room_id ||
    member.leftAt ||
    member.paused ||
    member.toolScope === 'reply' ||
    this.getRoom(member.roomId)?.status !== 'active' ||
    (member.bindingId && this.getBinding(member.bindingId)?.status !== 'active')
  )
    return { ok: false, error: '当前成员不可用' };
  const allowed = JSON.parse(String(row.allowed_members_json)) as string[];
  if (!allowed.includes(requesterMemberId)) {
    return { ok: false, error: '当前成员无权访问该资源' };
  }
  return { ok: true, content: String(row.content) };
}

export function acquireSessionLease(
  this: RoomStore,
  nativeSessionKey: string,
  holderId: string,
  ttlMs = 120_000,
): { ok: boolean; leaseEpoch: number } {
  const ts = nowIso();
  const exp = new Date(Date.now() + ttlMs).toISOString();
  return this.transaction(() => {
    const cur = this.db
      .prepare('SELECT holder_id, lease_epoch, expires_at FROM session_leases WHERE native_session_key = ?')
      .get(nativeSessionKey) as { holder_id: string; lease_epoch: number; expires_at: string } | undefined;

    if (cur && cur.holder_id !== holderId && (Date.now() < Date.parse(cur.expires_at) ||
        this.db.prepare('SELECT 1 FROM turn_jobs WHERE delivery_id=?').get(cur.holder_id))) {
      return { ok: false, leaseEpoch: Number(cur.lease_epoch) };
    }
    const nextEpoch = cur ? Number(cur.lease_epoch) + 1 : 1;
    this.db
      .prepare(
        `INSERT INTO session_leases (native_session_key, holder_id, lease_epoch, expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(native_session_key) DO UPDATE SET holder_id = excluded.holder_id, lease_epoch = excluded.lease_epoch, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
      )
      .run(nativeSessionKey, holderId, nextEpoch, exp, ts);
    return { ok: true, leaseEpoch: nextEpoch };
  });
}

export function releaseSessionLease(this: RoomStore, nativeSessionKey: string, holderId: string): void {
  this.db
    .prepare('DELETE FROM session_leases WHERE native_session_key = ? AND holder_id = ?')
    .run(nativeSessionKey, holderId);
}

// Owner-confirmed re-notification only. A stale UI action cannot repeat a later attempt.
export function retrySidecarNotice(this: RoomStore, id: string, expectedAttempt: number) {
  return this.transaction(() => {
    if (this.getConnectorConfig('antigravity')?.enabled === false) return false;
    const row = this.db
      .prepare(
        `
        SELECT d.id FROM deliveries d JOIN sidecar_claims c ON c.delivery_id=d.id
        JOIN bindings b ON b.id=d.binding_id JOIN members m ON m.member_id=d.target_member_id
        JOIN rooms r ON r.id=d.room_id JOIN rounds rd ON rd.id=d.round_id
        JOIN topics t ON t.id=rd.topic_id AND t.schedule_epoch=d.schedule_epoch AND (t.deadline_at IS NULL OR julianday(t.deadline_at)>julianday('now'))
        WHERE d.id=? AND d.state='accepted' AND d.native_request_id=d.id AND d.attempt_count=?
          AND b.product='antigravity' AND b.is_demo=0 AND b.status='active'
          AND b.binding_epoch=d.binding_epoch AND m.left_at IS NULL AND m.paused=0
          AND r.mode='live' AND r.status='active'
          AND NOT EXISTS (SELECT 1 FROM reply_challenges WHERE delivery_id=d.id)
          AND NOT EXISTS (SELECT 1 FROM tool_grants WHERE delivery_id=d.id AND expires_at>?)
      `,
      )
      .get(id, expectedAttempt, nowIso());
    if (!row) return false;
    this.db.prepare('DELETE FROM sidecar_claims WHERE delivery_id=?').run(id);
    this.updateDeliveryState(id, {
      state: 'queued_not_woken',
      incrementAttempt: true,
      errorText: '房主已确认重新通知原会话',
    });
    return true;
  });
}

export function acknowledgeSidecar(
  this: RoomStore,
  id: string,
  receipt: string,
  ok: boolean,
  exitCode: unknown,
) {
  return this.transaction(() => {
    const d = this.getDelivery(id);
    if (!d || !this.db.prepare('SELECT 1 FROM sidecar_claims WHERE delivery_id=? AND receipt=?').get(id, receipt))
      return false;
    if (d.recipientRead && d.state==='accepted') return true;
    if (d.state !== 'submitting' &&
        !(d.state === 'unknown_submit' && d.errorText === 'recovered_after_crash_needs_reconcile')) return false;
    this.updateDeliveryState(id, {
      state: ok ? 'accepted' : 'unknown_submit',
      errorText: ok ? null : 'Sidecar agentapi exit=' + (Number.isInteger(exitCode) ? exitCode : 'unknown'),
    });
    return true;
  });
}

// Model and effort come from the recipient's room settings, never from the sender or message.
export function claimSidecar(this: RoomStore) {
  return this.transaction(() => {
    if (this.getConnectorConfig('antigravity')?.enabled === false) return null;
    const row = this.db
      .prepare(
        `
        SELECT d.id, b.native_session_id, b.id AS binding, d.created_at, mm.model, mm.effort
        FROM deliveries d JOIN bindings b ON d.binding_id=b.id
        JOIN members m ON d.target_member_id=m.member_id LEFT JOIN member_models mm ON mm.member_id=m.member_id
        JOIN rooms r ON d.room_id=r.id JOIN rounds rd ON rd.id=d.round_id
        JOIN topics t ON t.id=rd.topic_id AND t.schedule_epoch=d.schedule_epoch AND (t.deadline_at IS NULL OR julianday(t.deadline_at)>julianday('now'))
        WHERE d.state='queued_not_woken' AND d.native_request_id=d.id AND d.attempt_count>0
          AND b.product='antigravity' AND b.is_demo=0 AND b.status='active'
          AND b.binding_epoch=d.binding_epoch AND m.left_at IS NULL AND m.paused=0
          AND r.mode='live' AND r.status='active'
          AND NOT EXISTS (SELECT 1 FROM sidecar_claims WHERE delivery_id=d.id)
          AND (EXISTS (SELECT 1 FROM delivery_supplements s JOIN deliveries p ON p.id=s.parent_id
            WHERE s.delivery_id=d.id AND p.binding_id=d.binding_id AND p.room_id=d.room_id AND p.state IN ('accepted','running'))
            OR NOT EXISTS (SELECT 1 FROM deliveries other JOIN bindings ob ON ob.id=other.binding_id
            WHERE other.state IN ('submitting','accepted','running','unknown_submit') AND ob.native_session_key=b.native_session_key AND other.id<>d.id))
        ORDER BY d.created_at, d.rowid LIMIT 1`,
      )
      .get();
    if (!row) return null;
    const deliveryId = String(row.id);
    const receipt = crypto.randomBytes(24).toString('base64url');
    this.db.prepare('INSERT INTO sidecar_claims VALUES (?,?,?)').run(deliveryId, receipt, nowIso());
    this.updateDeliveryState(deliveryId, { state: 'submitting', errorText: null });
    return {
      deliveryId,
      receipt,
      model: row.model ? String(row.model) + (row.effort ? '-' + row.effort : '') : undefined,
      bindingId: row.binding,
      conversationId: row.native_session_id,
      createdAt: row.created_at,
    };
  });
}

export function recordHookEvidence(
  this: RoomStore,
  input: {
    product: ProductId;
    nativeSessionId: string;
    rootSessionId?: string | null;
    toolName?: string | null;
    cwd?: string | null;
  },
): string {
  const id = uid('hk');
  const ts = nowIso();
  this.db.prepare('DELETE FROM hook_evidence WHERE expires_at<=?').run(ts);
  const exp = new Date(Date.now() + 30_000).toISOString();
  this.db
    .prepare(
      'INSERT INTO hook_evidence (id, product, native_session_id, root_session_id, tool_name, cwd, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      id,
      input.product,
      input.nativeSessionId,
      input.rootSessionId ?? null,
      input.toolName ?? null,
      input.cwd ?? null,
      exp,
      ts,
    );
  return id;
}

export function consumeHookEvidence(
  this: RoomStore,
  product: ProductId,
  nativeSessionId: string,
  toolName: string,
) {
  return (
    this.db
      .prepare(
        `DELETE FROM hook_evidence WHERE id=(SELECT id FROM hook_evidence
      WHERE product=? AND native_session_id=? AND tool_name=? AND expires_at>?
        AND (root_session_id IS NULL OR root_session_id=native_session_id)
      ORDER BY created_at LIMIT 1)`,
      )
      .run(product, nativeSessionId, toolName, nowIso()).changes === 1
  );
}

export function verifyHookEvidence(
  this: RoomStore,
  product: ProductId,
  nativeSessionId: string,
  toolName?: string,
): boolean {
  const row = this.db
    .prepare(
      `SELECT id FROM hook_evidence
         WHERE product = ? AND native_session_id = ? AND expires_at > ?
           AND (root_session_id IS NULL OR root_session_id = native_session_id)
           AND (? IS NULL OR tool_name = ?)
         ORDER BY created_at DESC LIMIT 1`,
    )
    .get(product, nativeSessionId, nowIso(), toolName ?? null, toolName ?? null);
  return Boolean(row);
}

import type { RoomStore } from '../store.ts';
import { type ApprovalRecord, type ProductId } from '@agent-chat/shared';
import { uid, nowIso } from './shared.ts';
// ==================== Approvals ====================

export function createApproval(
  this: RoomStore,
  input: {
    id?: string;
    roomId: string;
    memberId: string;
    title: string;
    toolName: string;
    relativePath: string;
    scopeSummary: string;
    riskLevel?: 'low' | 'medium' | 'high';
    ttlMinutes?: number;
  },
): ApprovalRecord {
  const id = input.id ?? uid('apr');
  const ts = nowIso();
  const expiresAt = new Date(Date.now() + (input.ttlMinutes ?? 10) * 60 * 1000).toISOString();
  this.db
    .prepare(
      `INSERT INTO approvals (id, room_id, member_id, title, tool_name, relative_path, scope_summary, risk_level, expires_at, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .run(
      id,
      input.roomId,
      input.memberId,
      input.title,
      input.toolName,
      input.relativePath,
      input.scopeSummary,
      input.riskLevel ?? 'medium',
      expiresAt,
      ts,
    );
  const created = queryApprovals(this, undefined, id)[0]!;
  this.emitEvent(input.roomId, 'approval.created', { approval: created });
  return created;
}

export function listApprovals(this: RoomStore, status?: ApprovalRecord['status']): ApprovalRecord[] {
  return queryApprovals(this, status);
}

function queryApprovals(store: RoomStore, status?: ApprovalRecord['status'], id?: string): ApprovalRecord[] {
  const db = store.db;
  const expired = db
    .prepare("UPDATE approvals SET status='expired', resolved_at=? WHERE status='pending' AND expires_at<=?")
    .run(nowIso(), nowIso());
  if (expired.changes) store.emitEvent(null, 'approval.expired', {});
  const where = id !== undefined ? 'WHERE a.id = ?' : status ? 'WHERE a.status = ?' : '';
  const rows = db
    .prepare(
      `
      SELECT a.*, r.name AS room_name, m.display_name AS member_display_name,
             m.product AS member_product, b.session_tail AS member_session_tail
      FROM approvals a
      JOIN rooms r ON r.id=a.room_id JOIN members m ON m.member_id=a.member_id
      LEFT JOIN bindings b ON b.id=m.binding_id
      ${where} ORDER BY a.created_at DESC
    `,
    )
    .all(...(id !== undefined ? [id] : status ? [status] : []));

  return rows.map((r) => ({
    id: String(r.id),
    roomId: String(r.room_id),
    roomName: r.room_name ? String(r.room_name) : undefined,
    memberId: String(r.member_id),
    memberDisplayName: r.member_display_name ? String(r.member_display_name) : undefined,
    memberProduct: r.member_product ? (String(r.member_product) as ProductId | 'human') : undefined,
    memberSessionTail: r.member_session_tail ? String(r.member_session_tail) : undefined,
    title: String(r.title),
    toolName: String(r.tool_name),
    relativePath: String(r.relative_path),
    scopeSummary: String(r.scope_summary),
    riskLevel: String(r.risk_level) as ApprovalRecord['riskLevel'],
    expiresAt: String(r.expires_at),
    status: String(r.status) as ApprovalRecord['status'],
    resolvedBy: (r.resolved_by as string | null) ?? null,
    resolvedAt: (r.resolved_at as string | null) ?? null,
    resolutionNote: (r.resolution_note as string | null) ?? null,
    createdAt: String(r.created_at),
  }));
}

export function resolveApproval(
  this: RoomStore,
  id: string,
  decision: 'allowed' | 'denied',
  resolvedBy: string,
  note?: string,
): { ok: boolean; error?: string; approval?: ApprovalRecord } {
  const ts = nowIso();
  return this.transaction(() => {
    const cur = queryApprovals(this, undefined, id)[0];
    if (!cur) return { ok: false, error: '审批记录不存在' };
    if (cur.status === 'expired') return { ok: false, error: '审批已过期，请由成员重新发起' };
    if (cur.status !== 'pending') return { ok: false, error: '该审批已处理，不可重复操作' };
    if (Date.now() > Date.parse(cur.expiresAt)) {
      this.db.prepare("UPDATE approvals SET status = 'expired', resolved_at = ? WHERE id = ?").run(ts, id);
      this.emitEvent(cur.roomId, 'approval.expired', {});
      return { ok: false, error: '审批已过期，请由成员重新发起' };
    }
    if (decision === 'allowed') {
      if (this.getRoom(cur.roomId)?.status !== 'active')
        return { ok: false, error: '讨论群未运行，不能放行' };
      const member = this.getMember(cur.memberId);
      if (!member || member.leftAt || member.paused) {
        return { ok: false, error: '申请成员已暂停或离群，禁止放行' };
      }
      const binding = member.bindingId && this.getBinding(member.bindingId);
      if (!binding || binding.status !== 'active' || member.roomId !== cur.roomId) {
        return { ok: false, error: '审批成员绑定无效' };
      }
      const cfg = this.getConnectorConfig(member.product as ProductId, binding.isDemo);
      if (cfg && !cfg.enabled) {
        return { ok: false, error: '对应产品连接器已停用，禁止放行' };
      }
    }
    this.db
      .prepare(
        'UPDATE approvals SET status = ?, resolved_by = ?, resolved_at = ?, resolution_note = ? WHERE id = ?',
      )
      .run(decision, resolvedBy, ts, note ?? null, id);
    const updated = queryApprovals(this, undefined, id)[0]!;
    this.emitEvent(updated.roomId, 'approval.resolved', { approval: updated });
    return { ok: true, approval: updated };
  });
}

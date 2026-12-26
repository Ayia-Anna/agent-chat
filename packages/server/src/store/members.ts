import type { RoomStore } from '../store.ts';
import {
  type CapabilityDeclaration,
  type MemberOrigin,
  type OnlineState,
  type ProductId,
  type RoomMemberRecord,
} from '@agent-chat/shared';
import { decodeFiles } from '../attachments.ts';
import crypto from 'node:crypto';
import { uid, nowIso } from './shared.ts';
const AVATAR_PALETTE = ['#FFBF48', '#E2DDC7', '#7FDECF', '#95BFEA', '#CCA8ED', '#FF9268'];

/**
 * Batch add bindings to a room as session-level members (Section 02, 07, 09, T19).
 * - Same native session already active in room -> returns existing memberId (status: 'already_in_room'), NEVER duplicates!
 * - Multiple different sessions of the SAME product -> each gets its own memberId!
 * - Re-joining after leaving -> creates a brand-new memberId (T22)!
 */
export function addMembersBatch(
  this: RoomStore,
  roomId: string,
  items: Array<{
    bindingId: string;
    displayName?: string;
    avatarColor?: string;
    roleNote?: string;
    visibleFromSeq?: number;
  }>,
): Array<{
  bindingId: string;
  status: 'joined' | 'already_in_room' | 'error';
  member?: RoomMemberRecord;
  error?: string;
}> {
  return this.transaction(() => {
    const room = this.getRoom(roomId);
    if (!room) {
      return items.map((i) => ({ bindingId: i.bindingId, status: 'error' as const, error: '房间不存在' }));
    }
    const latestSeq = this.getLatestSeq(roomId);
    const results: Array<{
      bindingId: string;
      status: 'joined' | 'already_in_room' | 'error';
      member?: RoomMemberRecord;
      error?: string;
    }> = [];

    const activeMembers = this.listMembers(roomId, false);
    let colorIdx = activeMembers.filter((m) => m.memberType === 'agent').length;

    for (const item of items) {
      const binding = this.getBinding(item.bindingId);
      if (!binding || binding.status !== 'active') {
        results.push({ bindingId: item.bindingId, status: 'error', error: '绑定不存在或已撤销' });
        continue;
      }
      if (binding.isDemo !== (room.mode === 'demo')) {
        results.push({ bindingId: item.bindingId, status: 'error', error: '演示与真实会话不能混用' });
        continue;
      }
      if (
        this.db
          .prepare('SELECT room_id FROM private_sessions WHERE native_key=? OR room_id=?')
          .get(binding.nativeSessionKey, roomId)
      ) {
        results.push({
          bindingId: item.bindingId,
          status: 'error',
          error: '专用私聊会话不能跨群复用或追加成员',
        });
        continue;
      }
      const isolated = this.db
        .prepare('SELECT room_id FROM isolated_sessions WHERE native_key=?')
        .get(binding.nativeSessionKey);
      const restricted = this.db.prepare('SELECT 1 FROM isolated_sessions WHERE room_id=?').get(roomId);
      if (
        (isolated && isolated.room_id !== roomId) ||
        (!isolated &&
          restricted &&
          this.db.prepare('SELECT 1 FROM members WHERE native_session_key=?').get(binding.nativeSessionKey))
      ) {
        results.push({
          bindingId: item.bindingId,
          status: 'error',
          error: '隔离群仅接受未入群对话，专属对话不可跨群使用',
        });
        continue;
      }
      if (restricted && !isolated)
        this.db.prepare('INSERT INTO isolated_sessions VALUES (?,?)').run(binding.nativeSessionKey, roomId);
      // Check if this native session is already an active member of this room
      const existing = this.db
        .prepare(
          'SELECT member_id FROM members WHERE room_id = ? AND native_session_key = ? AND left_at IS NULL',
        )
        .get(roomId, binding.nativeSessionKey) as { member_id: string } | undefined;
      if (existing) {
        results.push({
          bindingId: item.bindingId,
          status: 'already_in_room',
          member: this.getMember(existing.member_id)!,
        });
        continue;
      }

      // Compute non-colliding displayName if needed
      let displayName = (item.displayName || binding.displayName).trim();
      const sameName = activeMembers.some((m) => m.displayName === displayName);
      if (sameName) {
        displayName = `${displayName} · ${binding.sessionTail}`;
      }

      const memberId = uid('seat');
      const ts = nowIso();
      const color = item.avatarColor ?? AVATAR_PALETTE[colorIdx % AVATAR_PALETTE.length];
      colorIdx += 1;
      const permLabel =
        binding.capabilities.toolIsolation === 'room_sandbox' ? '房间受限沙箱' : '沿用原窗口权限';

      this.db
        .prepare(
          `INSERT INTO members (
              member_id, room_id, member_type, native_session_key, binding_id, product,
              display_name, avatar_color, role_note, origin, online_state, tool_permission_label,
              muted, paused, can_write, visible_from_seq, joined_at, left_at
            ) VALUES (?, ?, 'agent', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, NULL)`,
        )
        .run(
          memberId,
          roomId,
          binding.nativeSessionKey,
          binding.id,
          binding.product,
          displayName,
          color,
          item.roleNote ?? binding.nativeTitle,
          binding.origin,
          binding.onlineState,
          permLabel,
          item.visibleFromSeq ?? latestSeq,
          ts,
        );

      const member = this.getMember(memberId)!;
      activeMembers.push(member);
      this.emitEvent(roomId, 'member.joined', { member });
      results.push({ bindingId: item.bindingId, status: 'joined', member });
    }
    return results;
  });
}

export function getMember(this: RoomStore, memberId: string): RoomMemberRecord | null {
  const row = this.db
    .prepare(
      `SELECT m.*, b.session_tail, b.native_title, b.project_path, b.binding_epoch, b.capabilities_json, sm.model,sm.effort,mm.model AS model_override,mm.effort AS effort_override,
                (SELECT COUNT(*) FROM messages msg WHERE msg.from_member_id = m.member_id) AS speech_count
         FROM members m
         LEFT JOIN bindings b ON b.id = m.binding_id
         LEFT JOIN session_models sm ON sm.binding_id=b.id LEFT JOIN member_models mm ON mm.member_id=m.member_id
         WHERE m.member_id = ?`,
    )
    .get(memberId) as Record<string, unknown> | undefined;
  return row ? mapMember(row) : null;
}

export function listMembers(this: RoomStore, roomId: string, includeLeft = false): RoomMemberRecord[] {
  const where = includeLeft ? 'WHERE m.room_id = ?' : 'WHERE m.room_id = ? AND m.left_at IS NULL';
  const rows = this.db
    .prepare(
      `SELECT m.*, b.session_tail, b.native_title, b.project_path, b.binding_epoch, b.capabilities_json, sm.model,sm.effort,mm.model AS model_override,mm.effort AS effort_override,
                (SELECT COUNT(*) FROM messages msg WHERE msg.from_member_id = m.member_id) AS speech_count
         FROM members m
         LEFT JOIN bindings b ON b.id = m.binding_id
         LEFT JOIN session_models sm ON sm.binding_id=b.id LEFT JOIN member_models mm ON mm.member_id=m.member_id
         ${where}
         ORDER BY CASE WHEN m.member_type = 'human' THEN 0 ELSE 1 END, m.joined_at ASC`,
    )
    .all(roomId) as Array<Record<string, unknown>>;
  return rows.map((r) => mapMember(r));
}

export function nativeFolder(this: RoomStore, deliveryId: string): string | undefined {
  const row = this.db.prepare('SELECT folder FROM native_folders WHERE delivery_id=?').get(deliveryId);
  return row ? String(row.folder) : undefined;
}

export function updateMember(
  this: RoomStore,
  roomId: string,
  memberId: string,
  patch: Partial<{
    displayName: string;
    roleNote: string;
    muted: boolean;
    paused: boolean;
    avatar: string;
    isManager: boolean;
    toolScope: string;
    allowExports: boolean;
    autoApprove: string[];
    canWrite: boolean;
    onlineState: OnlineState;
  }>,
): RoomMemberRecord | null {
  return this.transaction(() => {
    const cur = this.getMember(memberId);
    if (!cur || cur.roomId !== roomId || cur.leftAt) return null;
    if (patch.autoApprove !== undefined) {
      const allowed = ['task.write'];
      if (cur.product === 'antigravity') allowed.push('host_model');
      if (['codex', 'opencode', 'antigravity'].includes(cur.product)) allowed.push('native_output');
      if (cur.product === 'kimi-code' || cur.product === 'deepseek-harness')
        allowed.push('acp.read', 'acp.edit', 'acp.execute');
      if (
        cur.memberType !== 'agent' ||
        !Array.isArray(patch.autoApprove) ||
        patch.autoApprove.length > allowed.length ||
        patch.autoApprove.some((k) => !allowed.includes(k))
      )
        throw new RangeError('无效的自动审批范围');
      this.db
        .prepare('UPDATE members SET auto_approve=?,approval_epoch=? WHERE member_id=? AND room_id=?')
        .run(JSON.stringify([...new Set(patch.autoApprove)]), cur.bindingEpoch ?? null, memberId, roomId);
    }
    if (
      !(patch.allowExports ?? cur.allowExports) &&
      (patch.autoApprove ?? cur.autoApprove)?.includes('native_output')
    ) {
      this.db
        .prepare('UPDATE members SET auto_approve=? WHERE member_id=?')
        .run(
          JSON.stringify((patch.autoApprove ?? cur.autoApprove ?? []).filter((k) => k !== 'native_output')),
          memberId,
        );
    }
    const scope = patch.toolScope ?? cur.toolScope!;
    if (!['reply', 'read', 'collaborate'].includes(scope)) throw new RangeError('无效工具权限');
    if (patch.isManager === true && (cur.memberType !== 'agent' || scope !== 'collaborate'))
      throw new RangeError('管理员需要协作权限');
    if (patch.isManager !== undefined || scope !== 'collaborate') {
      const promote = patch.isManager === true;
      this.db
        .prepare(
          'DELETE FROM manager_requests WHERE member_id IN (SELECT member_id FROM members WHERE room_id=? AND (? OR member_id=?))',
        )
        .run(roomId, promote ? 1 : 0, memberId);
      if (promote)
        this.db.prepare('UPDATE members SET is_manager=0 WHERE room_id=? AND is_manager=1').run(roomId);
      this.db.prepare('UPDATE members SET is_manager=? WHERE member_id=?').run(promote ? 1 : 0, memberId);
    }
    let avatar = cur.avatar!;
    if (patch.avatar !== undefined && patch.avatar !== avatar) {
      avatar = patch.avatar;
      this.db.prepare('DELETE FROM seat_avatars WHERE member_id=?').run(memberId);
      if (!['auto', 'initial', 'person', 'hex', 'arrow', 'terminal'].includes(avatar)) {
        if (
          typeof avatar !== 'string' ||
          avatar.length > 96000 ||
          !avatar.startsWith('data:image/webp;base64,')
        )
          throw new RangeError('无效头像');
        const [file] = decodeFiles([{ name: 'avatar.webp', data: avatar.split(',')[1] }]);
        if (file.mime !== 'image/webp') throw new RangeError('无效头像');
        avatar = crypto.randomUUID();
        this.db
          .prepare('INSERT INTO seat_avatars VALUES (?,?,?,?)')
          .run(memberId, avatar, file.mime, file.bytes);
      }
    }
    this.db
      .prepare(
        `UPDATE members
           SET avatar=?, tool_scope=?, allow_exports=?, display_name = ?, role_note = ?, muted = ?, paused = ?, can_write = ?, online_state = ?
           WHERE member_id = ? AND room_id = ?`,
      )
      .run(
        avatar,
        scope,
        (patch.allowExports ?? cur.allowExports) ? 1 : 0,
        patch.displayName ?? cur.displayName,
        patch.roleNote ?? cur.roleNote,
        (patch.muted ?? cur.muted) ? 1 : 0,
        (patch.paused ?? cur.paused) ? 1 : 0,
        (patch.canWrite ?? cur.canWrite) ? 1 : 0,
        patch.onlineState ?? cur.onlineState,
        memberId,
        roomId,
      );
    const updated = this.getMember(memberId)!;
    if (cur.autoApprove?.includes('host_model') && !updated.autoApprove?.includes('host_model'))
      this.revokeHosting(memberId, true);
    const withdrawPolicy =
      cur.autoApprove?.includes('native_output') && !updated.autoApprove?.includes('native_output');
    if (withdrawPolicy || (cur.allowExports && !updated.allowExports)) {
      // Re-enabling a grant later must never resurrect this delivery.
      const revoked = this.db
        .prepare(
          `SELECT d.id FROM deliveries d
          JOIN native_requests n ON n.message_id=d.message_id
          LEFT JOIN delivery_approvals da ON da.delivery_id=d.id
          LEFT JOIN approvals a ON a.id=da.approval_id
          WHERE d.target_member_id=? AND d.room_id=? AND (?=0 OR a.resolved_by='policy')
          AND d.state IN ('pending','submitting','waiting_approval','queued_not_woken','running','accepted','unknown_submit','candidate','ambiguous')`,
        )
        .all(memberId, roomId, updated.allowExports ? 1 : 0);
      for (const row of revoked) {
        this.db
          .prepare(
            `UPDATE approvals SET status='denied',resolved_at=?,resolution_note='native_permission_revoked'
            WHERE status='pending' AND id IN (SELECT approval_id FROM delivery_approvals WHERE delivery_id=?)`,
          )
          .run(nowIso(), row.id);
        this.updateDeliveryState(String(row.id), { state: 'cancelled', errorText: '原生产物权限已撤销' });
      }
    }
    this.emitEvent(roomId, 'member.updated', { member: updated });
    return updated;
  });
}

/**
 * Remove member from room (Section 02, 09, T22):
 * - Marks left_at (retains historical attribution and native session untouched)
 * - Cancels pending unsubmitted deliveries
 * - Does NOT delete the vendor's native session
 */
export function removeMember(
  this: RoomStore,
  roomId: string,
  memberId: string,
): { ok: boolean; cancelledDeliveries: number; openTaskCount: number } {
  const ts = nowIso();
  return this.transaction(() => {
    const cur = this.getMember(memberId);
    if (!cur || cur.roomId !== roomId || cur.leftAt || cur.memberType === 'human') {
      return { ok: false, cancelledDeliveries: 0, openTaskCount: 0 };
    }
    const openTasks = this.db
      .prepare(
        "SELECT COUNT(*) AS c FROM tasks WHERE room_id = ? AND (assignee_member_id = ? OR reviewer_member_id = ?) AND status != 'done'",
      )
      .get(roomId, memberId, memberId) as { c: number };

    this.db.prepare('UPDATE members SET left_at = ?, paused = 1 WHERE member_id = ?').run(ts, memberId);
    const cancelled = this.db
      .prepare(
        `SELECT id FROM deliveries WHERE target_member_id=?
        AND state NOT IN ('published','failed','cancelled')`,
      )
      .all(memberId);
    for (const d of cancelled)
      this.updateDeliveryState(String(d.id), { state: 'cancelled', errorText: 'member_left_room' });
    this.releaseUnsent(roomId, { memberId });
    // Deny pending approvals owned by removed member
    this.db
      .prepare(
        "UPDATE approvals SET status = 'denied', resolution_note = 'member_left_room', resolved_at = ? WHERE member_id = ? AND status = 'pending'",
      )
      .run(ts, memberId);

    this.emitEvent(roomId, 'member.left', { memberId, leftAt: ts });
    return {
      ok: true,
      cancelledDeliveries: cancelled.length,
      openTaskCount: Number(openTasks.c),
    };
  });
}

function mapMember(r: Record<string, unknown>): RoomMemberRecord {
  return {
    model: r.model ? String(r.model) : undefined,
    effort: r.effort ? String(r.effort) : undefined,
    modelOverride: r.model_override ? String(r.model_override) : undefined,
    effortOverride: r.effort_override ? String(r.effort_override) : undefined,
    memberId: String(r.member_id),
    roomId: String(r.room_id),
    memberType: String(r.member_type) as 'human' | 'agent',
    nativeSessionKey: (r.native_session_key as string | null) ?? null,
    bindingId: (r.binding_id as string | null) ?? null,
    product: String(r.product) as ProductId | 'human',
    displayName: String(r.display_name),
    avatarColor: String(r.avatar_color),
    roleNote: String(r.role_note),
    origin: String(r.origin) as MemberOrigin | 'human',
    onlineState: String(r.online_state) as OnlineState,
    autoApprove:
      r.approval_epoch != null && r.approval_epoch === r.binding_epoch
        ? JSON.parse(String(r.auto_approve))
        : [],
    isManager: !!r.is_manager,
    avatar: String(r.avatar),
    toolScope: r.tool_scope as RoomMemberRecord['toolScope'],
    allowExports: !!r.allow_exports,
    toolPermissionLabel: String(r.tool_permission_label),
    muted: Number(r.muted) === 1,
    paused: Number(r.paused) === 1,
    canWrite: Number(r.can_write) === 1,
    visibleFromSeq: Number(r.visible_from_seq),
    joinedAt: String(r.joined_at),
    leftAt: (r.left_at as string | null) ?? null,
    sessionTail: r.session_tail ? String(r.session_tail) : undefined,
    nativeTitle: r.native_title ? String(r.native_title) : undefined,
    projectPath: r.project_path ? String(r.project_path) : undefined,
    bindingEpoch:
      r.binding_epoch !== null && r.binding_epoch !== undefined ? Number(r.binding_epoch) : undefined,
    capabilities: r.capabilities_json
      ? (JSON.parse(String(r.capabilities_json)) as CapabilityDeclaration)
      : undefined,
    speechCount: r.speech_count !== undefined ? Number(r.speech_count) : 0,
  };
}

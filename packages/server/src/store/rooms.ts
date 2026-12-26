import type { RoomStore } from '../store.ts';
import { type RoomRecord } from '@agent-chat/shared';
import { uid, nowIso } from './shared.ts';
// ==================== Rooms & Members ====================

export function listProjects(this: RoomStore, mode: string) {
  return this.db
    .prepare("SELECT name FROM projects WHERE mode=? ORDER BY name='默认项目' DESC,rowid")
    .all(mode)
    .map((row) => String(row.name));
}

export function createProject(this: RoomStore, mode: string, name: string) {
  if (!['demo', 'live'].includes(mode) || !name || name.length > 48 || /[\x00-\x1f]/.test(name))
    throw new RangeError('项目名称无效');
  return (
    this.db.prepare('INSERT OR IGNORE INTO projects(mode,name) VALUES (?,?)').run(mode, name).changes === 1
  );
}

export function createRoom(
  this: RoomStore,
  input: {
    id?: string;
    projectName: string;
    name: string;
    description?: string;
    mode?: 'demo' | 'live';
    budgetTotal?: number;
  },
): RoomRecord {
  const id = input.id ?? uid('room');
  const ts = nowIso();
  const budget = input.budgetTotal ?? 4;
  return this.transaction(() => {
    const mode = input.mode ?? 'live';
    const project = input.projectName.trim() || '默认项目';
    this.createProject(mode, project);
    const canonical = this.db
      .prepare('SELECT name FROM projects WHERE mode=? AND name=?')
      .get(mode, project)!;
    this.db
      .prepare(
        `INSERT INTO rooms (id, project_name, name, description, mode, status, budget_total, budget_remaining, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      )
      .run(
        id,
        canonical.name,
        input.name,
        input.description ?? '',
        input.mode ?? 'live',
        budget,
        budget,
        ts,
        ts,
      );

    // Always insert human owner member
    this.db
      .prepare(
        `INSERT INTO members (
            member_id, room_id, member_type, native_session_key, binding_id, product,
            display_name, avatar_color, role_note, origin, online_state, tool_permission_label,
            muted, paused, can_write, visible_from_seq, joined_at, left_at
          ) VALUES (?, ?, 'human', NULL, NULL, 'human', '你', '#F4F0E5', '房主', 'human', 'auto_reply', '完全控制', 0, 0, 1, 0, ?, NULL)`,
      )
      .run(`owner_${id}`, id, ts);

    const room = this.getRoom(id)!;
    this.emitEvent(id, 'room.created', { room });
    return room;
  });
}

export function getRoom(this: RoomStore, id: string): RoomRecord | null {
  const r = this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return r ? mapRoom(r) : null;
}

export function listRooms(this: RoomStore, mode?: 'demo' | 'live'): RoomRecord[] {
  const rows = (
    mode
      ? this.db.prepare('SELECT * FROM rooms WHERE mode = ? ORDER BY created_at ASC').all(mode)
      : this.db.prepare('SELECT * FROM rooms ORDER BY created_at ASC').all()
  ) as Array<Record<string, unknown>>;
  return rows.map((r) => mapRoom(r));
}

export function updateRoom(
  this: RoomStore,
  id: string,
  patch: Partial<{
    status: RoomRecord['status'];
    budgetTotal: number;
    budgetRemaining: number;
    name: string;
  }>,
): RoomRecord | null {
  const ts = nowIso();
  return this.transaction(() => {
    const cur = this.getRoom(id);
    if (!cur) return null;
    const status = patch.status ?? cur.status;
    const budgetTotal = patch.budgetTotal ?? cur.budgetTotal;
    const budgetRemaining = patch.budgetRemaining ?? cur.budgetRemaining;
    const name = patch.name ?? cur.name;
    this.db
      .prepare(
        'UPDATE rooms SET status = ?, budget_total = ?, budget_remaining = ?, name = ?, updated_at = ? WHERE id = ?',
      )
      .run(status, budgetTotal, budgetRemaining, name, ts, id);
    const updated = this.getRoom(id)!;
    this.emitEvent(id, 'room.updated', { room: updated });
    return updated;
  });
}

function mapRoom(r: Record<string, unknown>): RoomRecord {
  return {
    id: String(r.id),
    projectName: String(r.project_name),
    name: String(r.name),
    description: String(r.description),
    mode: String(r.mode) as RoomRecord['mode'],
    status: String(r.status) as RoomRecord['status'],
    budgetTotal: Number(r.budget_total),
    budgetRemaining: Number(r.budget_remaining),
    deadlineAt: (r.deadline_at as string | null) ?? null,
    activeTopicId: (r.active_topic_id as string | null) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function getLatestSeq(this: RoomStore, roomId: string): number {
  const row = this.db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages WHERE room_id = ?')
    .get(roomId) as {
    m: number;
  };
  return Number(row.m);
}

import { pendingCounts } from '../interactions.ts';
import type { RoomStore } from '../store.ts';
import { projectFolderName, type RoomRecord } from '@agent-chat/shared';
import { roomBudgetLimit, uid, nowIso } from './shared.ts';
import { projectFolders } from '../project-folders.ts';
import { pruneProjectSerialization } from '../project-serialization.ts';
// ==================== Rooms & Members ====================

type Mode = RoomRecord['mode'];
const defaultProject = '默认项目';

// The unique (room_id, seq) index gives one seek per room. Renames, budget and
// membership changes also touch rooms.updated_at, but are not chat activity.
export function workspaceIndex(this: RoomStore, mode?: Mode) {
  const rows = this.db
    .prepare(
      `
    SELECT r.*, last.seq AS message_count
    FROM rooms r LEFT JOIN messages last ON last.rowid=(
      SELECT rowid FROM messages WHERE room_id=r.id ORDER BY seq DESC LIMIT 1
    )
    ${mode ? 'WHERE r.mode=?' : ''}
    ORDER BY last.created_at DESC, last.rowid DESC, r.rowid ASC
  `,
    )
    .all(...(mode ? [mode] : []));
  const projectMode = mode ?? 'demo';
  const rank = new Map<string, number>();
  for (const row of rows) {
    if (row.mode === projectMode && row.message_count && !rank.has(String(row.project_name)))
      rank.set(String(row.project_name), rank.size);
  }
  const projects = this.db
    .prepare(
      'SELECT name,pin_order,folders_json,project_id,revision FROM projects WHERE mode=? ORDER BY rowid',
    )
    .all(projectMode)
    .sort(
      (a, b) =>
        Number(b.pin_order) - Number(a.pin_order) ||
        (rank.get(String(a.name)) ?? rank.size) - (rank.get(String(b.name)) ?? rank.size),
    );
  const counts = mode === 'demo' ? undefined : pendingCounts(this);
  // Apply room pins only after ranking projects. Pinning a quiet group must
  // never make its parent look more recent.
  return {
    projects: projects.map((p) => String(p.name)),
    projectVersions: Object.fromEntries(projects.map((p) => [String(p.name), version(p)])),
    projectFolders: Object.fromEntries(
      projects.map((p) => [String(p.name), JSON.parse(String(p.folders_json)) as string[]]),
    ),
    pinnedProjects: projects.filter((p) => p.pin_order).map((p) => String(p.name)),
    rooms: rows
      .sort((a, b) => Number(b.pin_order) - Number(a.pin_order))
      .map((row) => ({
        ...mapRoom(row),
        pinned: Boolean(row.pin_order),
        pendingQuestions: counts?.get(String(row.id)) ?? 0,
        messageCount: Number(row.message_count ?? 0),
      })),
  };
}

export function listProjects(this: RoomStore, mode: Mode) {
  return this.workspaceIndex(mode).projects;
}

function validName(value: unknown, project: boolean) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > (project ? 48 : 128) || /[\x00-\x1f]/.test(name))
    throw new RangeError(project ? '项目名称无效' : '群聊名称无效');
  return name;
}

export function newProjectName(input: unknown, folders: unknown) {
  if (input != null && typeof input !== 'string') throw new RangeError('项目名称无效');
  return validName(input?.trim() || projectFolderName(Array.isArray(folders) ? folders[0] : undefined), true);
}

export function createProject(this: RoomStore, mode: string, name: string, folders?: unknown) {
  if (!['demo', 'live'].includes(mode)) throw new RangeError('无效工作区');
  name = newProjectName(name, folders);
  if (name === defaultProject) throw new RangeError('默认项目由系统管理');
  const roots = projectFolders(folders, mode === 'demo');
  return (
    this.db
      .prepare(
        'INSERT OR IGNORE INTO projects(mode,name,folders_json,project_id) VALUES (?,?,?,lower(hex(randomblob(16))))',
      )
      .run(mode, name, JSON.stringify(roots)).changes === 1
  );
}

function version(row: Record<string, unknown>) {
  return { projectId: String(row.project_id), revision: Number(row.revision) };
}

export function projectVersion(store: RoomStore, mode: Mode, name: string) {
  const row = store.db
    .prepare('SELECT project_id,revision FROM projects WHERE mode=? AND name=?')
    .get(mode, name);
  if (!row) throw new RangeError('项目不存在，请刷新后重试');
  return version(row);
}

export function getProjectFolders(this: RoomStore, mode: Mode, name: string): string[] {
  const row = this.db.prepare('SELECT folders_json FROM projects WHERE mode=? AND name=?').get(mode, name);
  if (!row) throw new RangeError('项目不存在，请刷新后重试');
  return JSON.parse(String(row.folders_json));
}

function projectName(store: RoomStore, mode: Mode, value: unknown) {
  const row = store.db
    .prepare('SELECT name FROM projects WHERE mode=? AND name=?')
    .get(mode, validName(value, true));
  if (!row) throw new RangeError('项目不存在，请刷新后重试');
  return String(row.name);
}

function pinOrder(store: RoomStore, table: 'projects' | 'rooms', mode: Mode, pinned: unknown) {
  if (typeof pinned !== 'boolean') throw new RangeError('无效置顶选项');
  return pinned
    ? Number(
        store.db.prepare(`SELECT COALESCE(MAX(pin_order),0)+1 AS n FROM ${table} WHERE mode=?`).get(mode)!.n,
      )
    : 0;
}

function moveProjectRooms(store: RoomStore, mode: Mode, name: string, next: string) {
  return store.db
    .prepare('UPDATE rooms SET project_name=? WHERE mode=? AND project_name=? RETURNING id')
    .all(next, mode, name)
    .map((row) => String(row.id));
}

export function editProject(this: RoomStore, mode: Mode, value: unknown, patch: Record<string, unknown>) {
  return this.transaction(() => {
    const name = projectName(this, mode, value);
    let movedRoomIds: string[] = [];
    if ('folders' in patch) {
      if (name === defaultProject) throw new RangeError('默认项目由系统管理');
      const roots = projectFolders(patch.folders, mode === 'demo');
      const expected = projectVersion(this, mode, name);
      if (patch.projectId !== expected.projectId || patch.revision !== expected.revision)
        throw new RangeError('项目版本冲突，请关闭编辑窗口，刷新后重新确认文件夹');
      this.db
        .prepare('UPDATE projects SET folders_json=?,revision=revision+1 WHERE project_id=?')
        .run(JSON.stringify(roots), expected.projectId);
      if (mode === 'live') pruneProjectSerialization(this);
    } else if ('pinned' in patch) {
      this.db
        .prepare('UPDATE projects SET pin_order=? WHERE mode=? AND name=?')
        .run(pinOrder(this, 'projects', mode, patch.pinned), mode, name);
    } else {
      if (name === defaultProject) throw new RangeError('默认项目不能重命名或删除');
      const next = validName(patch.newName, true);
      const conflict = this.db.prepare('SELECT name FROM projects WHERE mode=? AND name=?').get(mode, next);
      if (conflict && conflict.name !== name) throw new RangeError('同名项目已存在');
      this.db
        .prepare('UPDATE projects SET name=?,revision=revision+1 WHERE mode=? AND name=?')
        .run(next, mode, name);
      movedRoomIds = moveProjectRooms(this, mode, name, next);
    }
    this.emitEvent(null, 'project.updated', { mode, name, movedRoomIds });
  });
}

export function deleteProject(this: RoomStore, mode: Mode, value: unknown, deleteRoomIds?: unknown) {
  this.transaction(() => {
    const name = projectName(this, mode, value);
    if (name === defaultProject) throw new RangeError('默认项目不能删除');
    let movedRoomIds: string[] = [];
    if (deleteRoomIds === undefined) {
      movedRoomIds = moveProjectRooms(this, mode, name, defaultProject);
    } else {
      // Bind destructive consent to the exact group list shown when the dialog opened.
      if (!Array.isArray(deleteRoomIds)) throw new RangeError('无效的群聊列表');
      const expected = new Set(deleteRoomIds);
      const rooms = this.db.prepare('SELECT id FROM rooms WHERE mode=? AND project_name=?').all(mode, name);
      if (rooms.length !== deleteRoomIds.length || rooms.some((row) => !expected.has(row.id)))
        throw new RangeError('项目内的群聊已变动，请重新打开删除弹窗确认。');
      // Each room uses the same transaction and post-commit notifications as a single deletion.
      for (const row of rooms) this.deleteRoom(String(row.id), mode);
    }
    this.db.prepare('DELETE FROM projects WHERE mode=? AND name=?').run(mode, name);
    if (mode === 'live') pruneProjectSerialization(this);
    this.emitEvent(null, 'project.deleted', { mode, name, movedRoomIds });
  });
}

export function editRoom(this: RoomStore, id: string, mode: Mode, patch: Record<string, unknown>) {
  return this.transaction(() => {
    const room = this.getRoom(id);
    if (!room || room.mode !== mode) throw new RangeError('群聊不存在');
    if ('name' in patch)
      this.db.prepare('UPDATE rooms SET name=? WHERE id=?').run(validName(patch.name, false), id);
    else if ('projectName' in patch)
      this.db
        .prepare('UPDATE rooms SET project_name=? WHERE id=?')
        .run(projectName(this, mode, patch.projectName), id);
    else if ('pinned' in patch)
      this.db
        .prepare('UPDATE rooms SET pin_order=? WHERE id=?')
        .run(pinOrder(this, 'rooms', mode, patch.pinned), id);
    else throw new RangeError('无效的群聊操作');
    this.emitEvent(id, 'room.updated', { room: this.getRoom(id) });
  });
}

export function deleteRoom(this: RoomStore, id: string, mode: Mode) {
  this.transaction(() => {
    const room = this.getRoom(id);
    if (!room || room.mode !== mode) throw new RangeError('群聊不存在');
    if (
      this.db
        .prepare(
          `SELECT 1 FROM deliveries WHERE room_id=? AND state NOT IN ('failed','published','cancelled')
      UNION ALL SELECT 1 FROM approvals WHERE room_id=? AND status='pending' AND expires_at>? LIMIT 1`,
        )
        .get(id, id, nowIso())
    )
      throw new RangeError(
        '「' + room.name + '」还有未完成的请求。请先停止讨论，并处理待审批或待核对的投递。',
      );
    // Most room data cascades. Remove auxiliary rows without foreign keys,
    // but keep native-session isolation reservations and files on disk.
    for (const sql of [
      'DELETE FROM session_leases WHERE holder_id IN (SELECT id FROM deliveries WHERE room_id=?)',
      'DELETE FROM reviews WHERE delivery_id IN (SELECT id FROM deliveries WHERE room_id=?)',
      'DELETE FROM delivery_approvals WHERE delivery_id IN (SELECT id FROM deliveries WHERE room_id=?)',
      'DELETE FROM events WHERE room_id=?',
      'DELETE FROM rooms WHERE id=?',
    ])
      this.db.prepare(sql).run(id);
    this.emitEvent(id, 'room.deleted', { mode });
  });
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
  return this.transaction(() => {
    const follow = input.budgetTotal === undefined;
    const budget = follow ? this.getPreferences().defaultRoomBudget : roomBudgetLimit(input.budgetTotal);
    const mode = input.mode ?? 'live';
    const project = projectName(this, mode, input.projectName.trim() || defaultProject);
    this.db
      .prepare(
        `INSERT INTO rooms (id, project_name, name, description, mode, status, budget_total, budget_remaining, budget_follows_default, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        project,
        validName(input.name, false),
        input.description ?? '',
        input.mode ?? 'live',
        budget,
        budget,
        Number(follow),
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
    Record<string, unknown> | undefined;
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
    budgetTotal: number | null;
    budgetRemaining: number;
    name: string;
  }>,
): RoomRecord | null {
  const ts = nowIso();
  return this.transaction(() => {
    const cur = this.getRoom(id);
    if (!cur) return null;
    const status = patch.status ?? cur.status;
    const follow = patch.budgetTotal === undefined ? cur.budgetFollowsDefault : patch.budgetTotal === null;
    const budgetTotal =
      patch.budgetTotal === null
        ? this.getPreferences().defaultRoomBudget
        : roomBudgetLimit(patch.budgetTotal ?? cur.budgetTotal);
    const budgetRemaining = Math.min(budgetTotal, patch.budgetRemaining ?? cur.budgetRemaining);
    if (!Number.isSafeInteger(budgetRemaining) || budgetRemaining < 0)
      throw new RangeError('无效的剩余发言额度');
    const name = patch.name ?? cur.name;
    this.db
      .prepare(
        'UPDATE rooms SET status = ?, budget_total = ?, budget_remaining = ?, budget_follows_default = ?, name = ?, updated_at = ? WHERE id = ?',
      )
      .run(status, budgetTotal, budgetRemaining, Number(follow), name, ts, id);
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
    budgetFollowsDefault: Boolean(r.budget_follows_default),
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

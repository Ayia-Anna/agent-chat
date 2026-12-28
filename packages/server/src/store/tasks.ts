import type { RoomStore } from '../store.ts';
import { type ConclusionRecord, type TaskRecord } from '@agent-chat/shared';
import type { DatabaseSync } from 'node:sqlite';
import { uid, nowIso } from './shared.ts';
// ==================== Tasks & Conclusions ====================

export function createTask(
  this: RoomStore,
  input: {
    id?: string;
    roomId: string;
    sourceMessageId?: string | null;
    sourceSeq?: number | null;
    title: string;
    dependencies?:string[];
    dispatchGate?:boolean;
    goal?: string;
    assigneeMemberId: string;
    reviewerMemberId: string;
    status?: TaskRecord['status'];
    evidence?: string;
  },
): { ok: boolean; error?: string; task?: TaskRecord } {
  if (!input.title.trim()) return { ok: false, error: '任务标题不能为空' };
  for (const id of [input.assigneeMemberId, input.reviewerMemberId]) {
    const member = this.getMember(id);
    if (!member || member.roomId !== input.roomId || member.leftAt || member.memberType !== 'agent') {
      return { ok: false, error: '负责人和复核人必须是本群有效会话' };
    }
  }
  if (input.sourceMessageId) {
    const source = this.getMessage(input.sourceMessageId);
    if (
      !source ||
      source.roomId !== input.roomId ||
      ![input.assigneeMemberId, input.reviewerMemberId].every((id) => source.visibleTo.includes(id))
    ) {
      return { ok: false, error: '任务来源不属于本群或对任务成员不可见' };
    }
    input = { ...input, sourceSeq: source.seq };
  }
  if (input.assigneeMemberId === input.reviewerMemberId) {
    return { ok: false, error: '任务负责人与复核人必须为不同会话成员（第 15 节规范）' };
  }
  const dependencies=input.dependencies??[];
  if(!Array.isArray(dependencies)||dependencies.length>32||new Set(dependencies).size!==dependencies.length||
     dependencies.some(id=>typeof id!=='string'||this.getTask(id)?.roomId!==input.roomId))
    return {ok:false,error:'请检查前置任务是否属于本群且未重复'};
  if(input.status && input.status!=='todo' && dependencies.some(id=>this.getTask(id)?.status!=='done'))
    return {ok:false,error:'请先完成前置任务'};
  if(input.dispatchGate && this.db.prepare("SELECT 1 FROM tasks WHERE assignee_member_id=? AND dispatch_gate=1 AND status<>'done'")
      .get(input.assigneeMemberId)) return {ok:false,error:'负责人已有未完成的派单任务'};
  const id = input.id ?? uid('task');
  const ts = nowIso();
  this.db
    .prepare(
      `INSERT INTO tasks (id, room_id, source_message_id, source_seq, title, goal, assignee_member_id, reviewer_member_id, status, evidence, review_note, created_at, updated_at,dependencies,dispatch_gate)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.roomId,
      input.sourceMessageId ?? null,
      input.sourceSeq ?? null,
      input.title,
      input.goal ?? '',
      input.assigneeMemberId,
      input.reviewerMemberId,
      input.status ?? 'todo',
      input.evidence ?? '',
      ts,
      ts,JSON.stringify(dependencies),input.dispatchGate?1:0,
    );
  const task = this.getTask(id)!;
  this.emitEvent(input.roomId, 'task.created', { task });
  return { ok: true, task };
}

export function getTask(this: RoomStore, id: string): TaskRecord | undefined {
  return queryTasks(this.db, 'WHERE t.id=?', [id])[0];
}

export function listTasks(this: RoomStore, roomId?: string): TaskRecord[] {
  return roomId === undefined
    ? queryTasks(this.db, '', [])
    : queryTasks(this.db, 'WHERE t.room_id=?', [roomId]);
}

function queryTasks(db: DatabaseSync, filter: string, params: string[]): TaskRecord[] {
  const rows = db
    .prepare(
      `SELECT t.*, r.name AS room_name,
                (SELECT json_group_array(json_object('id',d.id,'product',b.product,'tail',b.session_tail,'state',d.state))
                   FROM task_dispatches a JOIN deliveries d ON d.round_id=a.round_id AND d.target_member_id=a.member_id
                   JOIN bindings b ON d.binding_id=b.id WHERE a.task_id=t.id) AS dispatches,
                ma.display_name AS assignee_name,
                mr.display_name AS reviewer_name
         FROM tasks t
         LEFT JOIN rooms r ON r.id = t.room_id
         LEFT JOIN members ma ON ma.member_id = t.assignee_member_id
         LEFT JOIN members mr ON mr.member_id = t.reviewer_member_id
         ${filter}
         ORDER BY t.created_at DESC`,
    )
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    roomId: String(r.room_id),
    roomName: r.room_name ? String(r.room_name) : undefined,
    sourceMessageId: (r.source_message_id as string | null) ?? null,
    sourceSeq: r.source_seq !== null && r.source_seq !== undefined ? Number(r.source_seq) : null,
    title: String(r.title),
    goal: String(r.goal),
    dispatches:JSON.parse(String(r.dispatches)),
    dependencies:JSON.parse(String(r.dependencies)),dispatchGate:Boolean(r.dispatch_gate),
    assigneeMemberId: String(r.assignee_member_id),
    assigneeDisplayName: r.assignee_name ? String(r.assignee_name) : undefined,
    reviewerMemberId: String(r.reviewer_member_id),
    reviewerDisplayName: r.reviewer_name ? String(r.reviewer_name) : undefined,
    status: String(r.status) as TaskRecord['status'],
    evidence: String(r.evidence),
    reviewNote: String(r.review_note),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }));
}

export function updateTask(
  this: RoomStore,
  id: string,
  patch: Partial<{ status: TaskRecord['status']; evidence: string; reviewNote: string }>,
): { ok: boolean; error?: string; task?: TaskRecord } {
  const cur = this.getTask(id);
  if (!cur) return { ok: false, error: '任务不存在' };
  const nextStatus = patch.status ?? cur.status;
  if(nextStatus!=='todo' && cur.dependencies?.some(id=>this.getTask(id)?.status!=='done'))
    return {ok:false,error:'请先完成所有前置任务的复核'};
  const nextEvidence = patch.evidence !== undefined ? patch.evidence : cur.evidence;
  const transitions: Record<TaskRecord['status'], TaskRecord['status'][]> = {
    todo: ['in_progress'],
    in_progress: ['in_review'],
    in_review: ['in_progress', 'done'],
    done: [],
  };
  if (cur.status !== nextStatus && !transitions[cur.status]?.includes(nextStatus)) {
    return { ok: false, error: '不允许跳过任务执行或复核步骤' };
  }
  if (['in_review', 'done'].includes(nextStatus) && !nextEvidence.trim()) {
    return { ok: false, error: '提交复核前必须附带验证证据' };
  }
  const ts = nowIso();
  this.db
    .prepare('UPDATE tasks SET status = ?, evidence = ?, review_note = ?, updated_at = ? WHERE id = ?')
    .run(
      nextStatus,
      nextEvidence,
      patch.reviewNote !== undefined ? patch.reviewNote : cur.reviewNote,
      ts,
      id,
    );
  const updated = this.getTask(id)!;
  this.emitEvent(updated.roomId, 'task.updated', { task: updated });
  return { ok: true, task: updated };
}

export function createConclusion(
  this: RoomStore,
  input: {
    id?: string;
    roomId: string;
    title: string;
    summary: string;
    sourceMessageIds: string[];
    sourceSeqs: number[];
    openQuestions: string[];
  },
): ConclusionRecord {
  if (!input.title.trim() || !input.sourceMessageIds.length) throw new RangeError('结论须有标题和来源');
  const sources = input.sourceMessageIds.map((id) => this.getMessage(id));
  if (sources.some((msg) => !msg || msg.roomId !== input.roomId)) throw new RangeError('结论来源不属于本群');
  input = { ...input, sourceSeqs: sources.map((msg) => msg!.seq) };
  const id = input.id ?? uid('conc');
  const ts = nowIso();
  this.db
    .prepare(
      `INSERT INTO conclusions (id, room_id, title, summary, source_message_ids_json, source_seqs_json, open_questions_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.roomId,
      input.title,
      input.summary,
      JSON.stringify(input.sourceMessageIds),
      JSON.stringify(input.sourceSeqs),
      JSON.stringify(input.openQuestions),
      ts,
    );
  const conc = this.listConclusions().find((c) => c.id === id)!;
  this.emitEvent(input.roomId, 'conclusion.created', { conclusion: conc });
  return conc;
}

export function listConclusions(this: RoomStore, roomId?: string): ConclusionRecord[] {
  const rows = this.db
    .prepare(
      `SELECT c.*, r.name AS room_name
         FROM conclusions c
         LEFT JOIN rooms r ON r.id = c.room_id
         WHERE (? IS NULL OR c.room_id=?)
         ORDER BY c.created_at DESC`,
    )
    .all(roomId ?? null, roomId ?? null) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    roomId: String(r.room_id),
    roomName: r.room_name ? String(r.room_name) : undefined,
    title: String(r.title),
    summary: String(r.summary),
    sourceMessageIds: JSON.parse(String(r.source_message_ids_json)) as string[],
    sourceSeqs: JSON.parse(String(r.source_seqs_json)) as number[],
    openQuestions: JSON.parse(String(r.open_questions_json)) as string[],
    createdAt: String(r.created_at),
  }));
}

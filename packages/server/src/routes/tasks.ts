import { workspace, applyWrite, checkReview } from '../task-tree.ts';
import { type RequestContext, sendJson, readJsonBody } from './request.ts';
export async function tasksRoute({
  req,
  res,
  url,
  pathname,
  method,
  store,
  scheduler,
}: RequestContext): Promise<void | false> {
  const scopedRooms = (url: URL) => {
    const mode = url.searchParams.get('mode');
    return mode === 'demo' || mode === 'live' ? new Set(store.listRooms(mode).map((r) => r.id)) : null;
  };
  const tree = /^\/v1\/tasks\/([^/]+)\/tree$/.exec(pathname);
  if (tree && method === 'POST') {
    const body = await readJsonBody(req);
    const result = await workspace(store, tree[1], body);
    if (body.action === 'review' && result.tree) {
      const task = store.getTask(tree[1])!;
      const reviewer = store.getMember(task.reviewerMemberId);
      if (
        !reviewer ||
        reviewer.isManager ||
        reviewer.canWrite ||
        reviewer.leftAt ||
        task.status !== 'in_review'
      )
        throw new RangeError('请选择普通、在群且独立的复核人');
      const answer = scheduler.sendMessage({
        roomId: task.roomId,
        mode: 'mention',
        confirmedPreview: true,
        responderMemberIds: [reviewer.memberId],
        visibleToMemberIds: [reviewer.memberId],
        replyToMessageId: task.sourceMessageId,
        idempotencyKey: 'review-task:' + task.id + ':' + result.tree.version,
        text:
          '请只做代码复核，不调用工具。列出问题与验证建议。\n版本 ' +
          result.tree.version +
          '\n' +
          result.tree.diff,
      });
      if (!answer.ok) throw new RangeError(answer.error);
    }
    sendJson(res, 200, result);
    return;
  }

  // ==================== Approvals ====================

  if (pathname === '/v1/approvals' && method === 'GET') {
    const rooms = scopedRooms(url);
    sendJson(res, 200, { approvals: store.listApprovals().filter((a) => !rooms || rooms.has(a.roomId)) });
    return;
  }

  const aprResolveMatch = /^\/v1\/approvals\/([^/]+)\/resolve$/.exec(pathname);
  if (aprResolveMatch && method === 'POST') {
    const id = decodeURIComponent(aprResolveMatch[1]);
    const body = await readJsonBody(req);
    const decision = body.decision;
    if (decision !== 'allowed' && decision !== 'denied') {
      sendJson(res, 400, { error: '无效审批决定' });
      return;
    }
    const note = body.note ? String(body.note) : undefined;
    const out =
      (decision === 'allowed' ? applyWrite(store, id, note) : undefined) ??
      scheduler.decide(id, decision, note);
    sendJson(res, out.ok ? 200 : 400, out);
    return;
  }

  // ==================== Tasks & Conclusions ====================

  if (pathname === '/v1/tasks' && method === 'GET') {
    const rooms = scopedRooms(url);
    const belongs = (item: { roomId: string }) => !rooms || rooms.has(item.roomId);
    const roomId = url.searchParams.get('roomId') ?? undefined;
    sendJson(res, 200, {
      tasks: store.listTasks(roomId).filter(belongs),
      conclusions: store.listConclusions(roomId).filter(belongs),
    });
    return;
  }

  if (pathname === '/v1/tasks' && method === 'POST') {
    const body = await readJsonBody(req);
    const out = store.createTask({
      roomId: String(body.roomId ?? ''),
      sourceMessageId: body.sourceMessageId ? String(body.sourceMessageId) : null,
      sourceSeq: body.sourceSeq !== undefined && body.sourceSeq !== null ? Number(body.sourceSeq) : null,
      title: String(body.title ?? '').trim(),
      goal: String(body.goal ?? ''),
      dependencies:body.dependencies as string[]|undefined,
      dispatchGate:body.dispatchGate===true,
      assigneeMemberId: String(body.assigneeMemberId ?? ''),
      reviewerMemberId: String(body.reviewerMemberId ?? ''),
    });
    sendJson(res, out.ok ? 201 : 400, out);
    return;
  }

  const taskPatchMatch = /^\/v1\/tasks\/([^/]+)$/.exec(pathname);
  if (taskPatchMatch && method === 'PATCH') {
    const id = decodeURIComponent(taskPatchMatch[1]);
    const body = await readJsonBody(req);
    const evidence = await checkReview(store, id, String(body.status), String(body.reviewNote || ''));
    const out = store.updateTask(id, {
      status: body.status
        ? (String(body.status) as 'todo' | 'in_progress' | 'in_review' | 'done')
        : undefined,
      evidence: evidence ?? (body.evidence !== undefined ? String(body.evidence) : undefined),
      reviewNote: body.reviewNote !== undefined ? String(body.reviewNote) : undefined,
    });
    sendJson(res, out.ok ? 200 : 400, out);
    return;
  }

  if (pathname === '/v1/conclusions' && method === 'POST') {
    const body = await readJsonBody(req);
    const conc = store.createConclusion({
      roomId: String(body.roomId ?? ''),
      title: String(body.title ?? '').trim(),
      summary: String(body.summary ?? ''),
      sourceMessageIds: Array.isArray(body.sourceMessageIds) ? body.sourceMessageIds.map(String) : [],
      sourceSeqs: Array.isArray(body.sourceSeqs) ? body.sourceSeqs.map(Number) : [],
      openQuestions: Array.isArray(body.openQuestions) ? body.openQuestions.map(String) : [],
    });
    sendJson(res, 201, { ok: true, conclusion: conc });
    return;
  }

  return false;
}

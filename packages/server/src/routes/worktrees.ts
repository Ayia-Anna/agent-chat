import { workspace, applyWrite, listWorktrees } from '../worktrees.ts';
import { type RequestContext, sendJson, readJsonBody } from './request.ts';
export async function worktreesRoute({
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
  const tree = /^\/v1\/rooms\/([^/]+)\/worktrees$/.exec(pathname);
  if (tree && method === 'GET') {
    sendJson(res, 200, { items: listWorktrees(store, tree[1]) });
    return;
  }
  if (tree && method === 'POST') {
    const body = await readJsonBody(req);
    const result = await workspace(store, tree[1], body);
    if (body.action === 'review' && result.tree) {
      const reviewer = store.getMember(String(body.reviewerId || ''));
      if (!reviewer || reviewer.roomId !== tree[1] || reviewer.memberType !== 'agent' ||
          reviewer.isManager || reviewer.canWrite || reviewer.leftAt || reviewer.paused ||
          reviewer.memberId === result.tree.member_id)
        throw new RangeError('请选择本群另一位可用的普通成员复核');
      const answer = scheduler.sendMessage({
        roomId: tree[1],
        mode: 'mention',
        confirmedPreview: true,
        responderMemberIds: [reviewer.memberId],
        visibleToMemberIds: [reviewer.memberId],
        idempotencyKey: 'review-tree:' + result.tree.id + ':' + reviewer.memberId + ':' + result.tree.version,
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
  return false;
}

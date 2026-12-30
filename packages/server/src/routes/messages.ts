import { roomBudgetLimit } from '../store/shared.ts';
import { defaultDirectory } from '../project-folders.ts';
import { roomMarkdown } from '../room-copy.ts';
import type { DiscussionMode } from '@agent-chat/shared';
import { type RequestContext, sendJson, readJsonBody } from './request.ts';
export async function messagesRoute({
  req,
  res,
  url,
  pathname,
  method,
  store,
  scheduler,
  collectReply,
}: RequestContext): Promise<void | false> {
  const copyMatch = /^\/v1\/rooms\/([^/]+)\/copy$/.exec(pathname);
  if (copyMatch && method === 'GET') {
    const room = store.getRoom(decodeURIComponent(copyMatch[1]));
    if (!room || room.mode !== url.searchParams.get('mode')) throw new RangeError('群聊不存在或已删除');
    const format = url.searchParams.get('format');
    if (format === 'directory') {
      const text =
        room.projectName === '默认项目'
          ? defaultDirectory()
          : store.getProjectFolders(room.mode, room.projectName)[0];
      if (!text) throw new RangeError('此项目还没有工作目录');
      sendJson(res, 200, { text });
    } else if (format === 'markdown') {
      sendJson(res, 200, { text: roomMarkdown(store.db, room) });
    } else throw new RangeError('未知复制格式');
    return;
  }
  const roomMsgsMatch = /^\/v1\/rooms\/([^/]+)\/messages$/.exec(pathname);
  if (roomMsgsMatch && method === 'GET') {
    const roomId = decodeURIComponent(roomMsgsMatch[1]);
    const q = url.searchParams;
    function number(key: string, max = Number.MAX_SAFE_INTEGER) {
      if (!q.has(key)) return undefined;
      const n = Number(q.get(key));
      if (!Number.isSafeInteger(n) || n < (key === 'afterSeq' ? 0 : 1) || n > max)
        throw new RangeError('无效分页参数');
      return n;
    }
    const afterSeq = number('afterSeq');
    let beforeSeq = number('beforeSeq');
    const limit = number('limit', 100) ?? 50;
    if (q.has('aroundId')) {
      const anchor = store.db
        .prepare('SELECT seq FROM messages WHERE room_id=? AND id=?')
        .get(roomId, q.get('aroundId'));
      if (anchor) beforeSeq = Number(anchor.seq) + 1 + Math.floor((limit - 1) / 2);
    }
    if (beforeSeq !== undefined && afterSeq !== undefined) throw new RangeError('游标冲突');
    const watch = q.get('watch')?.split(',').filter(Boolean) ?? [];
    if (watch.length > 100) throw new RangeError('观察范围过大');
    const messages = store.listMessages(
      roomId,
      undefined,
      undefined,
      q.size ? { beforeSeq, afterSeq, limit } : undefined,
    );
    const reserved = store.reservationMap(roomId, watch);
    sendJson(res, 200, {
      room: store.getRoom(roomId),
      reservationUpdates: Object.fromEntries(watch.map((id) => [id, reserved.get(id) ?? []])),
      members: store.listMembers(roomId, false),
      messages,
      latestSeq: store.getLatestSeq(roomId),
      hasEarlier: (messages[0]?.seq ?? 1) > 1,
      deliveryUpdates: watch.length ? Object.fromEntries(store.deliveryMap(roomId, watch)) : {},
    });
    return;
  }
  if (roomMsgsMatch && method === 'POST') {
    const roomId = decodeURIComponent(roomMsgsMatch[1]);
    const body = await readJsonBody(req);
    if (
      (body.audience !== undefined && body.audience !== 'all') ||
      (body.inline === true && body.visibleToMemberIds !== undefined)
    ) {
      sendJson(res, 409, { error: '群聊已统一共享，请刷新旧版工作台确认后重发' });
      return;
    }
    if (
      body.visibleToMemberIds !== undefined &&
      (!Array.isArray(body.visibleToMemberIds) || body.visibleToMemberIds.length === 0)
    ) {
      sendJson(res, 400, { error: '指定可见范围时必须明确提供成员' });
      return;
    }
    const result = scheduler.sendMessage({
      roomId,
      text: String(body.text ?? ''),
      mode: String(body.mode ?? 'mention') as DiscussionMode,
      confirmedPreview: body.confirmedPreview === true,
      followUp: body.followUp === true,
      deliveryMode: body.deliveryMode === 'steer' ? 'steer' : 'queue',
      inline: body.inline === true,
      mentions: body.mentions as import('@agent-chat/shared').MentionToken[] | undefined,
      attachments: body.attachments,
      inlineFiles: body.inlineFiles === true,
      nativeOutput: body.nativeOutput === true,
      responderMemberIds: Array.isArray(body.responderMemberIds) ? body.responderMemberIds.map(String) : [],
      visibleToMemberIds: Array.isArray(body.visibleToMemberIds)
        ? body.visibleToMemberIds.map(String)
        : undefined,
      replyToMessageId: body.replyToMessageId ? String(body.replyToMessageId) : null,
      idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : undefined,
    });
    sendJson(res, result.ok ? 201 : 400, result);
    return;
  }

  // Explicit one-shot CLI companion. Claim only a confirmed queued item for the
  // exact room and thread, never an uncertain submission or an already read job.
  if (pathname === '/v1/internal/codex/claim-wake' && method === 'POST') {
    const body = await readJsonBody(req);
    const id = String(body.deliveryId ?? '');
    const claimed = store.transaction(() => {
      const d = store.getDelivery(id);
      if (
        !d ||
        d.state !== 'queued_not_woken' ||
        d.nativeRequestId !== id ||
        d.reasonCode !== 'daemon_unavailable' ||
        d.roomId !== body.roomId
      )
        return false;
      const binding = store.getBinding(d.bindingId);
      const member = store.getMember(d.targetMemberId);
      const room = store.getRoom(d.roomId);
      if (
        !binding ||
        binding.isDemo ||
        binding.product !== 'codex' ||
        binding.status !== 'active' ||
        binding.nativeSessionId !== body.thread ||
        binding.bindingEpoch !== d.bindingEpoch ||
        !member ||
        member.leftAt ||
        member.paused ||
        member.bindingId !== binding.id ||
        room?.mode !== 'live' ||
        room.status !== 'active' ||
        store.getConnectorConfig('codex')?.enabled === false
      )
        return false;
      if (
        !store.db
          .prepare(
            `SELECT 1 FROM rounds r JOIN topics t ON r.topic_id=t.id
            WHERE r.id=? AND t.schedule_epoch=?
            AND NOT EXISTS (SELECT 1 FROM reply_challenges WHERE delivery_id=?)
            AND NOT EXISTS (SELECT 1 FROM tool_grants WHERE delivery_id=? AND expires_at>?)`,
          )
          .get(d.roundId, d.scheduleEpoch, id, id, new Date().toISOString())
      )
        return false;
      store.updateDeliveryState(id, { state: 'accepted', errorText: '由命令行恢复原线程，等待回复' });
      return true;
    });
    sendJson(res, claimed ? 200 : 409, { claimed });
    return;
  }

  const recheck = /^\/v1\/deliveries\/(del_[0-9a-f]{12})\/recheck$/.exec(pathname);
  if (recheck && method === 'POST') {
    const detail = await scheduler.recheckReply(recheck[1], collectReply);
    sendJson(res, 200, { ok: true, detail });
    return;
  }

  const retrySubmit = /^\/v1\/deliveries\/(del_[0-9a-f]{12})\/retry-submit$/.exec(pathname);
  if (retrySubmit && method === 'POST') {
    const body = await readJsonBody(req);
    scheduler.retrySubmit(retrySubmit[1], body.updatedAt);
    sendJson(res, 200, { ok: true });
    return;
  }

  const retryNotice = /^\/v1\/deliveries\/([^/]+)\/retry-notice$/.exec(pathname);
  if (retryNotice && method === 'POST') {
    const body = await readJsonBody(req);
    if (body.confirmed !== true || !Number.isSafeInteger(body.attemptCount)) {
      sendJson(res, 400, { error: '必须确认原投递及当前通知次数' });
      return;
    }
    const ok = store.retrySidecarNotice(decodeURIComponent(retryNotice[1]), Number(body.attemptCount));
    sendJson(res, ok ? 200 : 409, ok ? { ok } : { error: '投递已读取、正在处理或已失效，未再次通知' });
    return;
  }

  // Room controls: pause, resume, stop, budget
  const roomCtrlMatch = /^\/v1\/rooms\/([^/]+)\/(pause|resume|stop|budget)$/.exec(pathname);
  if (roomCtrlMatch?.[2] === 'budget' && method === 'PATCH') {
    const body = await readJsonBody(req);
    const budgetTotal = body.budgetTotal === null ? null : roomBudgetLimit(body.budgetTotal);
    const room = store.updateRoom(decodeURIComponent(roomCtrlMatch[1]), { budgetTotal });
    if (!room) throw new RangeError('群聊不存在或已删除');
    sendJson(res, 200, { ok: true, room });
    return;
  }
  if (roomCtrlMatch && method === 'POST') {
    const roomId = decodeURIComponent(roomCtrlMatch[1]);
    const action = roomCtrlMatch[2];
    if (action === 'pause') {
      sendJson(res, 200, { ok: scheduler.pauseRoom(roomId), room: store.getRoom(roomId) });
      return;
    }
    if (action === 'resume') {
      sendJson(res, 200, { ok: scheduler.resumeRoom(roomId), room: store.getRoom(roomId) });
      return;
    }
    if (action === 'stop') {
      const out = await scheduler.stopRoom(roomId);
      sendJson(res, 200, { ...out, room: store.getRoom(roomId) });
      return;
    }
    if (action === 'budget') {
      const body = await readJsonBody(req);
      if ('fill' in body && (body.fill !== true || 'delta' in body))
        throw new RangeError('无效的额度补充方式');
      if (body.fill !== true && typeof body.delta !== 'number') throw new RangeError('补充次数必须为正整数');
      const out = scheduler.addBudget(roomId, body.fill === true ? 'fill' : Number(body.delta));
      if (!out.ok) throw new RangeError('群聊不存在或补充次数无效');
      sendJson(res, 200, { ...out, room: store.getRoom(roomId) });
      return;
    }
  }

  const review = /^\/v1\/rooms\/([^/]+)\/deliveries\/([^/]+)\/review$/.exec(pathname);
  if (review && method === 'POST') {
    const { action, state, updatedAt } = await readJsonBody(req);
    if (
      (action !== 'adopt' && action !== 'close' && action !== 'release') ||
      typeof state !== 'string' ||
      typeof updatedAt !== 'string'
    )
      throw new RangeError('无效的投递操作');
    if (action === 'release') {
      sendJson(res, 200, scheduler.releaseClosedTurn(review[1], review[2], { state, updatedAt }));
      return;
    }
    sendJson(res, 200, scheduler.review(review[1], review[2], action === 'adopt', { state, updatedAt }));
    return;
  }

  return false;
}

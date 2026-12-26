import {fileBytes} from '../file-store.ts';
import { memberProfile, nativeRules } from '../profiles.ts';
import { type RequestContext, sendJson, readJsonBody } from './request.ts';
export async function workspaceRoute({
  req,
  res,
  url,
  pathname,
  method,
  store,
  adapters,
}: RequestContext): Promise<void | false> {
  const roomEntry = /^\/v1\/rooms\/([^/]+)$/.exec(pathname);
  if ((roomEntry || pathname === '/v1/projects') && (method === 'PATCH' || method === 'DELETE')) {
    const body = await readJsonBody(req);
    const { mode } = body;
    if (mode !== 'demo' && mode !== 'live') throw new RangeError('无效工作区');
    if (roomEntry) {
      const id = decodeURIComponent(roomEntry[1]);
      if (method === 'DELETE') store.deleteRoom(id, mode);
      else store.editRoom(id, mode, body);
    } else {
      if (method === 'DELETE') store.deleteProject(mode, body.name, body.deleteRoomIds);
      else store.editProject(mode, body.name, body);
    }
    sendJson(res, 200, {ok:true});
    return;
  }
  if (pathname === '/v1/projects' && method === 'POST') {
    const body = await readJsonBody(req);
    const name = String(body.name ?? '').trim();
    const mode = String(body.mode);
    if (!store.createProject(mode, name)) {
      sendJson(res, 409, { error: '同名项目已存在' });
      return;
    }
    store.emitEvent(null, 'project.created', { name, mode });
    sendJson(res, 201, { name });
    return;
  }

  const avatar = /^\/v1\/avatars\/([a-f0-9-]{36})$/.exec(pathname);
  if (avatar && method === 'GET') {
    const row = store.db.prepare('SELECT content FROM seat_avatars WHERE id=?').get(avatar[1]);
    if (!row) {
      sendJson(res, 404, { error: '头像已更新' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'image/webp',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(row.content);
    return;
  }

  const fileMatch = /^\/v1\/files\/([a-f0-9-]+)$/.exec(pathname);
  if (fileMatch && method === 'GET') {
    const file = store.db.prepare('SELECT name,mime FROM message_files WHERE id=?').get(fileMatch[1]);
    const bytes=file&&fileBytes(store.db,fileMatch[1]);
    if (!file||!bytes) {
      sendJson(res, 404, { error: '附件不存在' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': String(file.mime),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(String(file.name)),
    });
    res.end(bytes);
    return;
  }

  // ==================== Rooms ====================

  if (pathname === '/v1/rooms' && method === 'GET') {
    const mode = url.searchParams.get('mode');
    if (mode !== null && mode !== 'demo' && mode !== 'live') throw new RangeError('无效工作区');
    const index = store.workspaceIndex(mode ?? undefined);
    const rooms = index.rooms.map((r) => ({
      ...r,
      members: store.listMembers(r.id, false),
    }));
    sendJson(res, 200, { ...index, rooms });
    return;
  }

  if (pathname === '/v1/rooms' && method === 'POST') {
    const body = await readJsonBody(req);
    const name = String(body.name ?? '').trim();
    if (!name) {
      sendJson(res, 400, { error: '群名称不能为空' });
      return;
    }
    const budget = Number(body.budgetTotal ?? 4);
    if (body.mode !== undefined && body.mode !== 'demo' && body.mode !== 'live')
      throw new RangeError('无效工作区');
    const ids = Array.isArray(body.bindingIds) ? body.bindingIds.map(String) : [];
    if (
      !Number.isSafeInteger(budget) ||
      budget < 1 ||
      ids.some((id) => {
        const b = store.getBinding(id);
        return !b || b.status !== 'active' || b.isDemo !== (body.mode !== 'live');
      })
    ) {
      sendJson(res, 400, { error: '无效额度或成员与工作区不匹配' });
      return;
    }
    const { room, joinResults } = store.transaction(() => {
      const room = store.createRoom({
        projectName: String(body.projectName ?? '默认项目'),
        name,
        description: String(body.description ?? ''),
        mode: body.mode === 'live' ? 'live' : 'demo',
        budgetTotal: budget,
      });
      if (body.exclusive === true) {
        const key = ids.length === 1 && store.getBinding(ids[0])?.nativeSessionKey;
        if (!key || store.db.prepare('SELECT 1 FROM members WHERE native_session_key=?').get(key))
          throw new RangeError('专用私聊需选择一条从未入群的独立会话');
      }
      if (body.isolateHosts === true) {
        if (body.exclusive || room.mode !== 'live' || !ids.length)
          throw new RangeError('隔离群需选择真实成员');
        for (const id of ids) {
          const key = store.getBinding(id)?.nativeSessionKey;
          if (!key || store.db.prepare('SELECT 1 FROM members WHERE native_session_key=?').get(key))
            throw new RangeError('隔离群需要从未入群的独立对话');
          store.db.prepare('INSERT OR IGNORE INTO isolated_sessions VALUES (?,?)').run(key, room.id);
        }
      }
      const joinResults = store.addMembersBatch(
        room.id,
        ids.map((bindingId) => ({ bindingId })),
      );
      if (joinResults.some((x) => x.status === 'error')) throw new RangeError('成员已失效');
      if (body.exclusive === true)
        store.db
          .prepare('INSERT INTO private_sessions VALUES (?,?)')
          .run(store.getBinding(ids[0])!.nativeSessionKey, room.id);
      return { room, joinResults };
    });
    sendJson(res, 201, {
      room: { ...room, members: store.listMembers(room.id, false), messageCount: 0, pinned:false },
      joinResults,
    });
    return;
  }

  const roomMembersMatch = /^\/v1\/rooms\/([^/]+)\/members$/.exec(pathname);
  if (roomMembersMatch && method === 'GET') {
    const roomId = decodeURIComponent(roomMembersMatch[1]);
    sendJson(res, 200, { members: store.listMembers(roomId, false) });
    return;
  }
  if (roomMembersMatch && method === 'POST') {
    const roomId = decodeURIComponent(roomMembersMatch[1]);
    const body = await readJsonBody(req);
    const items = Array.isArray(body.items)
      ? (body.items as Array<{ bindingId: string; displayName?: string; roleNote?: string }>)
      : Array.isArray(body.bindingIds)
        ? (body.bindingIds as string[]).map((bindingId) => ({ bindingId }))
        : [];
    const results = store.addMembersBatch(roomId, items);
    sendJson(res, 200, { results, members: store.listMembers(roomId, false) });
    return;
  }

  const rules = /^\/v1\/rooms\/([^/]+)\/members\/([^/]+)\/opencode-rules$/.exec(pathname);
  if (rules && (method === 'GET' || method === 'PATCH')) {
    try {
      sendJson(
        res,
        200,
        await nativeRules(
          store,
          adapters,
          rules[1],
          rules[2],
          method === 'PATCH' ? await readJsonBody(req) : undefined,
        ),
      );
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      sendJson(res, 400, { error: e.message });
    }
    return;
  }
  const profile = /^\/v1\/rooms\/([^/]+)\/members\/([^/]+)\/model$/.exec(pathname);
  if (profile && (method === 'GET' || method === 'PATCH')) {
    try {
      const result = await memberProfile(
        store,
        adapters,
        profile[1],
        profile[2],
        method === 'PATCH' ? await readJsonBody(req) : undefined,
      );
      sendJson(res, 200, result);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      sendJson(res, 400, { error: e.message });
    }
    return;
  }

  const singleMemberMatch = /^\/v1\/rooms\/([^/]+)\/members\/([^/]+)$/.exec(pathname);
  if (singleMemberMatch && method === 'PATCH') {
    const [, roomId, memberId] = singleMemberMatch.map(decodeURIComponent);
    const body = await readJsonBody(req);
    if (
      ['muted', 'paused', 'canWrite', 'allowExports', 'isManager'].some(
        (key) => key in body && typeof body[key] !== 'boolean',
      )
    ) {
      sendJson(res, 400, { error: '权限字段必须为布尔值' });
      return;
    }
    const updated = store.updateMember(roomId, memberId, {
      autoApprove: body.autoApprove as string[] | undefined,
      isManager: body.isManager as boolean | undefined,
      avatar: body.avatar as string | undefined,
      toolScope: body.toolScope as string | undefined,
      allowExports: body.allowExports as boolean | undefined,
      displayName: body.displayName !== undefined ? String(body.displayName) : undefined,
      roleNote: body.roleNote !== undefined ? String(body.roleNote) : undefined,
      muted: body.muted !== undefined ? Boolean(body.muted) : undefined,
      paused: body.paused !== undefined ? Boolean(body.paused) : undefined,
      canWrite: body.canWrite !== undefined ? Boolean(body.canWrite) : undefined,
    });
    sendJson(res, updated ? 200 : 404, { ok: Boolean(updated), member: updated });
    return;
  }
  if (singleMemberMatch && method === 'DELETE') {
    const [, roomId, memberId] = singleMemberMatch.map(decodeURIComponent);
    const out = store.removeMember(roomId, memberId);
    sendJson(res, out.ok ? 200 : 404, out);
    return;
  }

  return false;
}

import { fileBytes } from '../file-store.ts';
import { memberProfile, nativeRules } from '../profiles.ts';
import type { ProductId } from '@agent-chat/shared';
import { roomBudgetLimit } from '../store/shared.ts';
import { newProjectName, projectVersion } from '../store/rooms.ts';
import { roles, saveRole, planSeats } from '../role-templates.ts';
import { dispatchPolicy, setDispatchPolicy } from '../dispatch.ts';
import { projectSerialization, setProjectSerialization } from '../project-serialization.ts';
import { diagnostics } from '../diagnostics.ts';
import { inviteNewSession, pendingInvites, resolveInvite, newSessionOptions } from '../session-invites.ts';
import { type RequestContext, sendJson, readJsonBody } from './request.ts';
export async function workspaceRoute({
  req,
  res,
  url,
  pathname,
  method,
  store,
  adapters,
  scheduler,
}: RequestContext): Promise<void | false> {
  if (pathname === '/v1/roles' && ['GET', 'POST', 'DELETE'].includes(method)) {
    const mode = url.searchParams.get('mode');
    if (mode !== 'demo' && mode !== 'live') throw new RangeError('无效工作区');
    if (method === 'POST') saveRole(store, adapters, mode, await readJsonBody(req));
    if (method === 'DELETE')
      store.db
        .prepare('DELETE FROM role_templates WHERE mode=? AND id=?')
        .run(mode, url.searchParams.get('id'));
    sendJson(res, 200, { roles: roles(store, mode) });
    return;
  }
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
      const current = projectVersion(store, mode, String(body.name));
      if (body.projectId !== current.projectId || body.revision !== current.revision) {
        sendJson(res, 409, { error: '项目版本冲突，请关闭窗口，刷新后重新确认' });
        return;
      }
      if (method === 'DELETE') store.deleteProject(mode, body.name, body.deleteRoomIds);
      else store.editProject(mode, body.name, body);
    }
    sendJson(res, 200, { ok: true });
    return;
  }
  if (pathname === '/v1/projects' && method === 'POST') {
    const body = await readJsonBody(req);
    const name = newProjectName(body.name, body.folders);
    const mode = body.mode;
    if (mode !== 'demo' && mode !== 'live') throw new RangeError('无效工作区');
    if (!store.createProject(mode, name, body.folders)) {
      sendJson(res, 409, { error: '同名项目已存在' });
      return;
    }
    store.emitEvent(null, 'project.created', { name, mode });
    sendJson(res, 201, {
      name,
      ...projectVersion(store, mode, name),
      folders: store.getProjectFolders(mode, name),
    });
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
    const bytes = file && fileBytes(store.db, fileMatch[1]);
    if (!file || !bytes) {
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
    const budget = body.budgetTotal === undefined ? undefined : roomBudgetLimit(body.budgetTotal);
    if (body.mode !== undefined && body.mode !== 'demo' && body.mode !== 'live')
      throw new RangeError('无效工作区');
    const ids = Array.isArray(body.bindingIds) ? body.bindingIds.map(String) : [];
    if (
      ids.some((id) => {
        const b = store.getBinding(id);
        return !b || b.status !== 'active' || b.isDemo !== (body.mode !== 'live');
      })
    ) {
      sendJson(res, 400, { error: '成员与工作区不匹配' });
      return;
    }
    const { room, joinResults, inviteSeats } = store.transaction(() => {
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
      return { room, joinResults, inviteSeats: planSeats(store, room, body) };
    });
    const seats = (await inviteSeats?.(adapters)) ?? [];
    sendJson(res, 201, {
      seats,
      room: { ...room, members: store.listMembers(room.id, false), messageCount: 0, pinned: false },
      joinResults,
    });
    return;
  }

  if (pathname === '/v1/diagnostics' && method === 'GET') {
    sendJson(res, 200, { measurements: diagnostics(store) });
    return;
  }
  const limits = /^\/v1\/rooms\/([^/]+)\/dispatch$/.exec(pathname);
  if (limits && (method === 'GET' || method === 'PATCH')) {
    const id = decodeURIComponent(limits[1]);
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      if ('projectSerialization' in body) {
        const value = body.projectSerialization;
        if (
          !value ||
          typeof value !== 'object' ||
          !('enabled' in value) ||
          !('projectId' in value) ||
          !('revision' in value) ||
          'product' in body ||
          'ceiling' in body
        )
          throw new RangeError('无效的跨群排队设置');
        setProjectSerialization(store, id, value.enabled, value);
      } else setDispatchPolicy(store, id, body.product, body.ceiling);
    }
    sendJson(res, 200, {
      limits: dispatchPolicy(store, id),
      defaultRoomBudget: store.getPreferences().defaultRoomBudget,
      projectSerialization: projectSerialization(store, id),
      journal: store.getRoom(id) ? scheduler.journal?.paths(id) : undefined,
    });
    return;
  }
  const pending = /^\/v1\/rooms\/([^/]+)\/invites$/.exec(pathname);
  if (pending && (method === 'GET' || method === 'POST')) {
    const id = decodeURIComponent(pending[1]);
    if (method === 'POST') {
      const body = await readJsonBody(req);
      await resolveInvite(store, adapters, id, String(body.id), body.action);
    }
    sendJson(res, 200, { items: pendingInvites(store, id) });
    return;
  }

  const invitation = /^\/v1\/rooms\/([^/]+)\/new-session$/.exec(pathname);
  if (invitation && (method === 'GET' || method === 'POST')) {
    const roomId = decodeURIComponent(invitation[1]);
    if (method === 'GET') {
      const product = url.searchParams.get('product') as ProductId;
      sendJson(res, 200, await newSessionOptions(store, adapters, roomId, product));
    } else {
      sendJson(res, 201, await inviteNewSession(store, adapters, roomId, await readJsonBody(req)));
    }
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
      ['muted', 'paused', 'canWrite', 'allowExports', 'allowNativeOutput', 'isManager'].some(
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
      allowNativeOutput: body.allowNativeOutput as boolean | undefined,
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

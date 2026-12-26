import { antigravityWrite } from '../native-exports.ts';
import { cacheProfile } from '../profiles.ts';
import { type RequestContext, sendJson, readJsonBody } from './request.ts';
export async function bridgeRoute(
  { req, res, pathname, method, store }: RequestContext,
  sidecarToken: string,
  hookToken: string,
): Promise<void | false> {
  // Internal Sidecar endpoints (authenticated by sidecarToken)
  if (pathname === '/v1/internal/sidecar/antigravity/next' && method === 'GET') {
    if (req.headers.authorization !== `Bearer ${sidecarToken}`) {
      sendJson(res, 401, { error: 'Unauthorized sidecar token' });
      return;
    }
    const next = store.claimSidecar();
    if (!next) {
      res.writeHead(204);
      res.end();
      return;
    }
    sendJson(res, 200, next);
    return;
  }

  if (pathname === '/v1/internal/sidecar/antigravity/ack' && method === 'POST') {
    if (req.headers.authorization !== `Bearer ${sidecarToken}`) {
      sendJson(res, 401, { error: 'Unauthorized sidecar token' });
      return;
    }
    const body = await readJsonBody(req);
    const deliveryId = String(body.deliveryId ?? '');
    if (
      typeof body.ok !== 'boolean' ||
      typeof body.receipt !== 'string' ||
      !store.acknowledgeSidecar(deliveryId, body.receipt, body.ok, body.exitCode)
    ) {
      sendJson(res, 409, { error: '过期或无效的 Sidecar 回执' });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  // Internal Hook correlation endpoint (authenticated by hookToken)
  if (
    ['/v1/internal/hooks/antigravity', '/v1/internal/hooks/codex'].includes(pathname) &&
    method === 'POST'
  ) {
    const product = pathname.endsWith('/codex') ? 'codex' : 'antigravity';
    if (req.headers.authorization !== `Bearer ${hookToken}`) {
      sendJson(res, 401, { error: 'Unauthorized hook token' });
      return;
    }
    const body = await readJsonBody(req);
    if (
      body.mode === 'stop' ||
      !body.conversationId ||
      (body.rootConversationId && body.rootConversationId !== body.conversationId)
    ) {
      sendJson(res, 400, { error: '非根会话工具调用' });
      return;
    }
    if (product === 'antigravity' && body.toolName === 'write_file') {
      const allow =
        typeof body.file === 'string' &&
        typeof body.conversationId === 'string' &&
        antigravityWrite(store, body.conversationId, body.file);
      sendJson(res, 200, { allow });
      return;
    }
    const toolName = String(body.toolName ?? '')
      .split('__')
      .pop()!;
    if (!/^room_(read|reply|ask|members|read_artifact)$/.test(toolName)) {
      sendJson(res, 400, { error: '未识别的工具' });
      return;
    }
    if (toolName === 'room_read' || toolName === 'room_reply') {
      const deliveryId = String(body.deliveryId ?? '');
      const del = store.getDelivery(deliveryId);
      const binding = del && store.getBinding(del.bindingId);
      if (
        !binding ||
        binding.product !== product ||
        binding.nativeSessionId !== body.conversationId ||
        binding.status !== 'active' ||
        binding.bindingEpoch !== del!.bindingEpoch
      ) {
        sendJson(res, 403, { error: '投递与宿主不匹配' });
        return;
      }
      if (
        product === 'antigravity' &&
        typeof body.modelName === 'string' &&
        /^[a-zA-Z0-9_. ()/-]{1,110}$/.test(body.modelName)
      ) {
        const match = /^(.+?)(?:[-_ ]| \()(low|medium|high|extra|xhigh|max|ultra|minimal)\)?$/i.exec(
          body.modelName,
        );
        const model = match?.[1] ?? body.modelName;
        const effort = match?.[2].toLowerCase();
        cacheProfile(store, binding.id, model, effort);
        store.emitEvent(del!.roomId, 'member.updated', { memberId: del!.targetMemberId });
      }
      store.db
        .prepare('INSERT OR REPLACE INTO tool_grants VALUES (?,?,?)')
        .run(deliveryId, toolName, new Date(Date.now() + 30000).toISOString());
    }
    const id = store.recordHookEvidence({
      product,
      nativeSessionId: String(body.conversationId ?? ''),
      rootSessionId: body.rootConversationId ? String(body.rootConversationId) : null,
      toolName,
      cwd: body.cwd ? String(body.cwd) : null,
    });
    sendJson(res, 200, { ok: true, evidenceId: id });
    return;
  }

  return false;
}

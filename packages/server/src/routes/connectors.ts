import { measure } from '../diagnostics.ts';
import { cacheProfile } from '../profiles.ts';
import type { ProductId } from '@agent-chat/shared';
import { type RequestContext, sendJson, readJsonBody } from './request.ts';
export async function connectorsRoute({
  req,
  res,
  url,
  pathname,
  method,
  store,
  adapters,
  mcp,
  streams,
  access,
}: RequestContext): Promise<void | false> {
  // MCP Streamable HTTP endpoint (2026-07-28 stateless JSON-RPC)
  if (pathname === '/v1/mcp' && method === 'POST') {
    const body = await readJsonBody(req);
    streams.add(res);
    const resp = await mcp
      .handleHttpRpc(body, () => res.destroyed || res.writableEnded)
      .finally(() => streams.delete(res));
    if (res.destroyed || res.writableEnded) return;
    if (!resp) {
      res.writeHead(202);
      res.end();
      return;
    }
    sendJson(res, 200, resp);
    return;
  }

  if (pathname === '/v1/opencode/access' && ['GET', 'PUT', 'DELETE'].includes(method)) {
    const body = method === 'PUT' ? await readJsonBody(req) : {};
    try {
      sendJson(
        res,
        200,
        await access(
          method,
          body,
          () =>
            !!store.db
              .prepare(
                "SELECT 1 FROM bindings WHERE product='opencode' AND is_demo=0 AND status='active' LIMIT 1",
              )
              .get(),
        ),
      );
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      sendJson(res, 400, { error: e.message });
    }
    return;
  }

  // ==================== Connectors & Candidates ====================

  if (pathname === '/v1/connectors' && method === 'GET') {
    const mode = url.searchParams.get('mode') === 'live' ? false : true;
    const connectors = await adapters.probeAll(store, mode);
    sendJson(res, 200, { connectors });
    return;
  }

  const connMatch = /^\/v1\/connectors\/([^/]+)$/.exec(pathname);
  if (connMatch && method === 'PATCH') {
    const product = decodeURIComponent(connMatch[1]) as ProductId;
    if (!adapters.supports(product)) throw new RangeError('未知产品');
    const body = await readJsonBody(req);
    store.setConnectorConfig(
      product,
      body.enabled !== false,
      body.customBinaryPath ? String(body.customBinaryPath) : null,
      body.endpointUrl ? String(body.endpointUrl) : null,
      url.searchParams.get('mode') === 'demo',
    );
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/v1/candidates' && method === 'GET') {
    const mode = url.searchParams.get('mode');
    const isDemo = mode === 'live' ? false : mode === 'demo' ? true : undefined;
    const bindings = store.listBindings({ isDemo });
    sendJson(res, 200, { bindings });
    return;
  }

  if (pathname === '/v1/candidates/discover' && method === 'POST') {
    const body = await readJsonBody(req);
    const product = String(body.product ?? 'codex') as ProductId;
    if (store.getConnectorConfig(product, false)?.enabled === false) {
      sendJson(res, 200, { discovered: 0, bindings: [] });
      return;
    }
    const projectPath = body.projectPath ? String(body.projectPath) : undefined;
    const adapter = adapters.get(product, false);
    const found = await measure(store, 'discovery', product, () => adapter.discover(projectPath));
    const bindings = store.transaction(() =>
      found.map((s) => {
        if (product === 'antigravity' && !s.projectPath) {
          const paired = store
            .listBindings({ product, isDemo: false })
            .find((b) => b.nativeSessionId === s.nativeSessionId);
          if (paired) return paired;
        }
        const binding = store.upsertBinding({
          product,
          surface: s.surface,
          storeLocator: s.storeLocator,
          accountScope: s.accountScope,
          storeNamespace: s.storeNamespace,
          nativeSessionId: s.nativeSessionId,
          projectPath: s.projectPath,
          nativeTitle: s.nativeTitle,
          displayName: s.nativeTitle.slice(0, 12) || `${product}-${s.nativeSessionId.slice(-4)}`,
          origin: 'original',
          onlineState: s.onlineState,
          capabilities: s.capabilities,
          isDemo: false,
        });
        if (s.model) cacheProfile(store, binding.id, s.model, s.effort);
        return binding;
      }),
    );
    sendJson(res, 200, { discovered: bindings.length, bindings });
    return;
  }

  // ==================== Pairings & Bindings ====================

  if (pathname === '/v1/pairings' && method === 'POST') {
    const body = await readJsonBody(req);
    const product = String(body.product ?? 'antigravity') as ProductId;
    const projectPath = String(body.projectPath ?? process.cwd());
    if (!adapters.supports(product)) {
      sendJson(res, 400, { error: '该产品暂不可配对' });
      return;
    }
    const pairing = store.createPairing(product, projectPath);
    sendJson(res, 201, { pairing });
    return;
  }

  const pairingLookup = /^\/v1\/pairings\/([^/]+)$/.exec(pathname);
  if (pairingLookup && method === 'GET') {
    const pairing = store.getPairing(decodeURIComponent(pairingLookup[1]));
    sendJson(res, pairing ? 200 : 404, { pairing });
    return;
  }

  const pairClaimMatch = /^\/v1\/pairings\/([^/]+)\/claim$/.exec(pathname);
  if (pairClaimMatch && method === 'POST') {
    const code = decodeURIComponent(pairClaimMatch[1]);
    const body = await readJsonBody(req);
    const resClaim = mcp.callTool('room_join', { ...body, code });
    sendJson(res, resClaim.ok ? 200 : 400, resClaim);
    return;
  }

  const pairConfirmMatch = /^\/v1\/pairings\/([^/]+)\/confirm$/.exec(pathname);
  if (pairConfirmMatch && method === 'POST') {
    const code = decodeURIComponent(pairConfirmMatch[1]);
    const resConfirm = store.confirmPairing(code);
    sendJson(res, resConfirm.ok ? 200 : 400, resConfirm);
    return;
  }

  const bindRevokeMatch = /^\/v1\/bindings\/([^/]+)$/.exec(pathname);
  if (bindRevokeMatch && method === 'DELETE') {
    const id = decodeURIComponent(bindRevokeMatch[1]);
    const revoked = store.revokeBinding(id);
    sendJson(res, revoked ? 200 : 404, { ok: Boolean(revoked), binding: revoked });
    return;
  }

  return false;
}

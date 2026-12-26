import { settingsRoute } from '../settings-route.ts';
import { seedDemoWorkspace } from '../seed.ts';
import type { ProductId } from '@agent-chat/shared';
import { type RequestContext, sendJson, readJsonBody } from './request.ts';
export async function systemRoute({
  req,
  res,
  url,
  pathname,
  method,
  store,
  scheduler,
}: RequestContext): Promise<void | false> {
  if (pathname === '/v1/desktop' && method === 'POST') {
    const b = await readJsonBody(req);
    if (b.action === 'stop') {
      if (b.confirmed !== true || !['live', 'demo'].includes(String(b.mode)))
        throw new RangeError('需要确认停止的工作区');
      const targets = store.listRooms().filter((r) => r.mode === b.mode && r.status !== 'stopped');
      // Freeze all rooms before waiting on any host.
      const results = await Promise.all(targets.map((r) => scheduler.stopRoom(r.id)));
      sendJson(res, 200, {
        stopped: targets.length,
        externalWarnings: results.flatMap((result, i) =>
          result.externalWarnings.map((note) => targets[i].name + ' · ' + note),
        ),
      });
      return;
    }
    if (b.action === 'pause') for (const r of store.listRooms()) scheduler.pauseRoom(r.id);
    const active = store.db
      .prepare(
        "SELECT COUNT(*) n FROM deliveries WHERE state IN ('pending','submitting','running','waiting_approval','accepted','queued_not_woken')",
      )
      .get()!.n;
    sendJson(res, 200, { active, approvals: store.listApprovals('pending').length });
    return;
  }
  // ==================== Preferences, Export & Demo Reset ====================

  if (pathname === '/v1/preferences' || pathname === '/v1/cleanup') {
    const response = await settingsRoute(store, pathname, method, () => readJsonBody(req));
    if (response) {
      sendJson(res, 200, response);
      return;
    }
  }

  if (pathname === '/v1/export/sanitized' && method === 'GET') {
    // Diagnostics contain only counts, never transcripts, titles, paths or session IDs.
    const mode = url.searchParams.get('mode') === 'live' ? 'live' : 'demo';
    const rooms = store.listRooms(mode);
    const summary = {
      exportedAt: new Date().toISOString(),
      mode,
      roomCount: rooms.length,
      messageCount: rooms.reduce((sum, room) => sum + store.getLatestSeq(room.id), 0),
      connections: ['codex', 'antigravity', 'opencode', 'deepseek-harness', 'kimi-code'].map((product) => ({
        product,
        enabled: store.getConnectorConfig(product as ProductId, mode === 'demo')?.enabled !== false,
      })),
    };
    sendJson(res, 200, summary);
    return;
  }

  if (pathname === '/v1/demo/reset' && method === 'POST') {
    store.transaction(() => {
      store.resetDemoData();
      seedDemoWorkspace(store);
    });
    sendJson(res, 200, { ok: true });
    return;
  }

  return false;
}

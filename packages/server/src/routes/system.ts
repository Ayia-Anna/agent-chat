import { takeAlerts } from '../desktop-alerts.ts';
import { fileBytes } from '../file-store.ts';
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
  updates,
  desktopOwner,
  desktopManaged,
}: RequestContext): Promise<void | false> {
  function workload() {
    const active = store.db.prepare(
      "SELECT COUNT(*) n FROM deliveries WHERE state IN ('pending','submitting','running','waiting_approval','accepted','queued_not_woken')",
    ).get()!.n;
    const approvals = store.db.prepare(
      "SELECT COUNT(*) n FROM approvals a JOIN rooms r ON a.room_id=r.id WHERE r.mode='live' AND a.status='pending' AND a.expires_at>?",
    ).get(new Date().toISOString())!.n;
    return {active, approvals};
  }
  if (pathname === '/v1/updates' && method === 'GET') {
    sendJson(res, 200, updates.status());
    return;
  }
  if (pathname === '/v1/updates' && method === 'POST') {
    const b = await readJsonBody(req);
    if (b.action === 'check') sendJson(res, 200, await updates.check());
    else if (b.action === 'auto-check') {
      void updates.checkIfDue();
      sendJson(res, 200, updates.status());
    } else if (b.action === 'install') {
      await updates.refreshForInstall(b.version);
      sendJson(res, 202, updates.install(b.version));
    } else throw new RangeError('未知的更新操作');
    return;
  }
  if (pathname === '/v1/desktop' && method === 'POST') {
    const b = await readJsonBody(req);
    if (b.action === 'attachment') {
      if (!desktopOwner) {
        sendJson(res,403,{error:'仅限当前桌面进程'});
        return;
      }
      const id=String(b.outcome??'');
      const file=store.db.prepare('SELECT path FROM message_files WHERE id=?').get(id);
      if (!file || !fileBytes(store.db,id)) throw new RangeError('原附件已移动、删除或无法读取');
      sendJson(res,200,{path:file.path});
      return;
    }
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
    const state = workload();
    if (!desktopOwner && (b.action === 'desktop-poll' || b.action === 'desktop-report')) {
      sendJson(res, 403, {error:'仅限当前桌面进程'});
      return;
    }
    if (b.action === 'desktop-poll') {
      void updates.checkIfDue();
      const update=updates.poll();
      sendJson(res, 200, {...state, update, alerts: !update && b.alerts===true ? takeAlerts(store) : null});
    } else if (b.action === 'desktop-report') sendJson(res, 200, {allowed: updates.report(b.outcome)});
    else if(b.action==='status' && b.alerts===true && !desktopManaged)
      sendJson(res,200,{...state,alerts:takeAlerts(store)});
    else sendJson(res, 200, state);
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

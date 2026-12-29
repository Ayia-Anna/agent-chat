import { cleanup } from './cleanup.ts';
import { contextOptions } from './context.ts';
import type { RoomStore } from './store.ts';

export async function settingsRoute(
  store: RoomStore,
  pathname: string,
  method: string | undefined,
  readBody: () => Promise<Record<string, unknown>>,
) {
  if (pathname === '/v1/cleanup' && method === 'POST') {
    const body = await readBody();
    if (body.confirmed === true && !Array.isArray(body.selection)) throw new RangeError('请指定预览条目');
    return await cleanup(store, body.confirmed === true ? body.selection : undefined);
  }

  if (pathname === '/v1/preferences' && method === 'GET') {
    return { preferences: store.getPreferences() };
  }

  if (pathname === '/v1/preferences' && method === 'PATCH') {
    const body = await readBody();
    if (body.context !== undefined) body.context = contextOptions(body.context);
    store.transaction(() => {
      for (const [k, v] of Object.entries(body)) store.setPreference(k, v);
    });
    return { ok: true, preferences: store.getPreferences() };
  }
}

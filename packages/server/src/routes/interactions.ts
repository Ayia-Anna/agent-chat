import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { answerInteraction, getInteraction, listInteractions } from '../interactions.ts';
import { type RequestContext, readJsonBody, sendJson } from './request.ts';

// Only construct a host's own documented session route, never use a URL
// supplied by the question, the browser or an arbitrary command handler.
export function interactionLink(product: string, id: string) {
  if (product === 'codex' && /^[a-zA-Z0-9_-]+$/.test(id)) return 'codex://threads/' + id;
  if (product === 'opencode' && /^ses[a-zA-Z0-9._-]{1,253}$/.test(id) && !id.includes('..'))
    return 'opencode://session/' + id;
  return null;
}

// All three routes use the workbench credential. Neither the MCP credential
// nor an adapter-controlled URL may open an application or resolve a question.
export async function interactionsRoute({
  req,
  res,
  pathname,
  method,
  store,
}: RequestContext): Promise<void | false> {
  const list = /^\/v1\/rooms\/([^/]+)\/interactions$/.exec(pathname);
  if (list && method === 'GET') {
    sendJson(res, 200, { interactions: listInteractions(store, decodeURIComponent(list[1])) });
    return;
  }
  const action = /^\/v1\/interactions\/([^/]+)\/(answer|open)$/.exec(pathname);
  if (!action || method !== 'POST') return false;
  const id = decodeURIComponent(action[1]);
  const body = await readJsonBody(req);
  if (action[2] === 'answer') {
    if (answerInteraction(store, id, body)) {
      sendJson(res, 200, { ok: true });
      return;
    }
  } else {
    const item = getInteraction(store, id);
    if (item) {
      const uri = interactionLink(item.product, item.nativeSessionId);
      if (!uri) throw new RangeError('请在原应用中打开该会话');
      const command =
        process.platform === 'win32'
          ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe')
          : process.platform === 'darwin'
            ? 'open'
            : 'xdg-open';
      try {
        await promisify(execFile)(
          command,
          process.platform === 'win32' ? ['url.dll,FileProtocolHandler', uri] : [uri],
          { windowsHide: true, timeout: 5000 },
        );
        sendJson(res, 200, { ok: true });
      } catch {
        sendJson(res, 503, { error: '无法打开原会话，请在原应用中切换到该会话' });
      }
      return;
    }
  }
  sendJson(res, 409, { error: '问题已处理或失效，请刷新后查看' });
}

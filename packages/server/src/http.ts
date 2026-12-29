import { currentVersion, UpdateManager } from './updates.ts';
import { bridgeRoute } from './routes/bridge.ts';
import { connectorsRoute } from './routes/connectors.ts';
import { workspaceRoute } from './routes/workspace.ts';
import { messagesRoute } from './routes/messages.ts';
import { interactionsRoute } from './routes/interactions.ts';
import { eventsRoute } from './routes/events.ts';
import { worktreesRoute } from './routes/worktrees.ts';
import { systemRoute } from './routes/system.ts';
import { sendJson, type RequestContext } from './routes/request.ts';
import { configureAccess } from './opencode-access.ts';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { generateSecretToken } from '@agent-chat/shared';
import type { RoomStore } from './store.ts';
import type { RoomScheduler } from './scheduler.ts';
import type { AdapterRegistry } from './adapters/registry.ts';
import type { AgentChatMcpHandler } from './mcp.ts';

// Only bridge endpoints use their own credentials. All other routes run after bearer authentication.
const routes = [
  connectorsRoute,
  workspaceRoute,
  messagesRoute,
  interactionsRoute,
  eventsRoute,
  worktreesRoute,
  systemRoute,
];

export interface HttpServerOptions {
  host?: string;
  port?: number;
  credentialDir?: string;
  mcpToken?: string;
  bearerToken?: string;
  hookToken?: string;
  sidecarToken?: string;
  staticDir?: string | null;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/**
 * Hardened Local HTTP + Fetch-SSE Server (Sections 09 & 11, T12):
 * - Binds strictly to 127.0.0.1
 * - Enforces strict `Host` header check (anti-DNS Rebinding)
 * - Enforces `Origin` check on mutating requests (anti-CSRF)
 * - Uses per-instance random Bearer Token with bootstrap for same-origin UI
 */
export function createHttpServer(
  store: RoomStore,
  scheduler: RoomScheduler,
  adapters: AdapterRegistry,
  mcp: AgentChatMcpHandler,
  opts: HttpServerOptions = {},
) {
  const host = opts.host ?? '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error('Local server requires IPv4 loopback');
  const bearerToken = opts.bearerToken ?? generateSecretToken(24);
  const sidecarToken = opts.sidecarToken || generateSecretToken(24);
  const mcpToken = opts.mcpToken || generateSecretToken(24);
  const hookToken = opts.hookToken || generateSecretToken(24);
  let boundPort = opts.port ?? 43120;

  const access = configureAccess(
    adapters.opencode,
    opts.credentialDir && path.join(opts.credentialDir, 'opencode-' + boundPort + '.json'),
  );

  const isAllowedHost = (hostHeader: string): boolean => {
    const lower = hostHeader.toLowerCase();
    return (
      lower === `127.0.0.1:${boundPort}` ||
      lower === `localhost:${boundPort}` ||
      lower === `[::1]:${boundPort}`
    );
  };

  const updates = new UpdateManager();
  const desktopKey = process.env.AGENT_CHAT_DESKTOP_UPDATE_KEY;
  delete process.env.AGENT_CHAT_DESKTOP_UPDATE_KEY;
  // A different Vite project can bind either common dev port. Only trust the
  // exact origin explicitly selected for this development server.
  const devOrigin =
    !desktopKey && process.env.AGENT_CHAT_DESKTOP !== '1' ? process.env.AGENT_CHAT_DEV_ORIGIN : undefined;
  const isAllowedOrigin = (origin: string, host: string): boolean =>
    origin === 'http://' + host.toLowerCase() ||
    (origin === devOrigin && /^http:\/\/(?:127\.0\.0\.1|localhost):(?:5173|4173)$/.test(origin));

  const streams = new Set<http.ServerResponse>();
  const checkAuth = (req: http.IncomingMessage): boolean => {
    const auth = req.headers.authorization;
    return auth === `Bearer ${bearerToken}`;
  };

  // Desktop hosts can preconnect to the bridge and leave a socket open without
  // ever sending HTTP headers. Drain actual responses, then close those sockets.
  let closing = false,
    activeResponses = 0;
  const server = http.createServer(async (req, res) => {
    if (closing) {
      res.destroy();
      return;
    }
    activeResponses++;
    res.once('close', () => {
      activeResponses--;
      if (closing && !activeResponses) server.closeAllConnections();
    });
    try {
      // 1. Strict Host header check (anti-DNS Rebinding, Section 11 & T12)
      const hostHeader = req.headers.host;
      if (!hostHeader || !isAllowedHost(hostHeader)) {
        sendJson(res, 403, { error: 'Forbidden Host header (anti-DNS Rebinding)' });
        return;
      }

      const origin = req.headers.origin;
      if (origin !== undefined) {
        if (!isAllowedOrigin(origin, hostHeader)) {
          sendJson(res, 403, { error: 'Forbidden Origin header' });
          return;
        }
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      const pathname = url.pathname;
      const method = req.method || 'GET';

      // Health & bootstrap (same-origin local UI fetches token)
      if (method === 'GET' && pathname === '/v1/health') {
        sendJson(res, 200, { ok: true, version: currentVersion, port: boundPort, pid: process.pid });
        return;
      }

      // Same-origin UI session bootstrap: returns a per-instance Bearer token for local UI
      if (method === 'GET' && pathname === '/v1/bootstrap') {
        sendJson(res, 200, { ok: true, token: bearerToken, port: boundPort });
        return;
      }

      const context: RequestContext = {
        req,
        res,
        url,
        pathname,
        method,
        store,
        scheduler,
        adapters,
        mcp,
        collectReply: (id) => {
          if (opts.credentialDir) mcp.collectReplies(opts.credentialDir, boundPort, id);
        },
        access,
        updates,
        desktopManaged: !!desktopKey,
        desktopOwner: !!desktopKey && req.headers['x-agentchat-desktop'] === desktopKey,
        streams,
      };
      if (
        pathname.startsWith('/v1/internal/') &&
        (await bridgeRoute(context, sidecarToken, hookToken)) !== false
      )
        return;
      // Serve built React UI static assets on non-/v1 routes
      if (!pathname.startsWith('/v1/')) {
        if (opts.staticDir && fs.existsSync(opts.staticDir)) {
          const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
          const candidate = path.resolve(opts.staticDir, rel);
          const safeFile =
            candidate.startsWith(path.resolve(opts.staticDir) + path.sep) &&
            fs.existsSync(candidate) &&
            fs.statSync(candidate).isFile()
              ? candidate
              : path.join(opts.staticDir, 'index.html');
          if (fs.existsSync(safeFile)) {
            const ext = path.extname(safeFile).toLowerCase();
            res.writeHead(200, {
              'Content-Type': MIME[ext] || 'application/octet-stream',
            });
            fs.createReadStream(safeFile).pipe(res);
            return;
          }
        }
        sendJson(res, 404, { error: 'Not found' });
        return;
      }

      // All /v1/* business endpoints require auth
      if (
        !checkAuth(req) &&
        !(pathname === '/v1/mcp' && req.headers.authorization === 'Bearer ' + mcpToken)
      ) {
        sendJson(res, 401, { error: 'Unauthorized: missing or invalid Bearer token' });
        return;
      }

      if (method !== 'GET' && updates.status().phase === 'applying' && pathname !== '/v1/desktop') {
        sendJson(res, 503, { error: '正在安装更新，请稍后重试。' });
        return;
      }
      for (const handle of routes) if ((await handle(context)) !== false) return;
      sendJson(res, 404, { error: `Unknown endpoint: ${method} ${pathname}` });
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status =
        err instanceof SyntaxError || err instanceof URIError || err instanceof RangeError
          ? 400
          : err instanceof Error && err.message === 'Payload too large'
            ? 413
            : 500;
      sendJson(res, status, {
        error:
          err instanceof RangeError ? err.message : status === 500 ? '服务端处理失败' : '请求格式或大小无效',
      });
    }
  });

  return {
    server,
    bearerToken,
    mcpToken,
    sidecarToken,
    hookToken,
    async listen(): Promise<{ host: string; port: number; url: string }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        // Windows can assign ephemeral ports blocked by Fetch, including 10080.
        const bind = () =>
          server.listen(opts.port ?? 43120, host, () => {
            const addr = server.address();
            boundPort = typeof addr === 'object' && addr ? addr.port : boundPort;
            if (
              opts.port === 0 &&
              ((boundPort >= 6665 && boundPort <= 6669) ||
                [
                  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6679, 6697, 10080,
                ].includes(boundPort))
            ) {
              server.close(() => bind());
              return;
            }
            server.off('error', reject);
            resolve({ host, port: boundPort, url: `http://${host}:${boundPort}` });
          });
        bind();
      });
    },
    close(): Promise<void> {
      closing = true;
      for (const stream of streams) stream.end();
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (!activeResponses) server.closeAllConnections();
      });
    },
  };
}

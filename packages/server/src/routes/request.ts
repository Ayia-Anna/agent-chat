import type http from 'node:http';
import type { RoomStore } from '../store.ts';
import type { RoomScheduler } from '../scheduler.ts';
import type { AdapterRegistry } from '../adapters/registry.ts';
import type { AgentChatMcpHandler } from '../mcp.ts';
import type { configureAccess } from '../opencode-access.ts';

export interface RequestContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  pathname: string;
  method: string;
  store: RoomStore;
  scheduler: RoomScheduler;
  adapters: AdapterRegistry;
  mcp: AgentChatMcpHandler;
  collectReply?: (deliveryId: string) => void;
  desktopOwner: boolean;
  desktopManaged: boolean;
  updates: import('../updates.ts').UpdateManager;
  access: ReturnType<typeof configureAccess>;
  streams: Set<http.ServerResponse>;
}

export const readJsonBody = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
  const allowFiles =
    req.method === 'POST' && /^\/v1\/(mcp|rooms\/[^/]+\/messages)$/.test(req.url?.split('?', 1)[0] ?? '');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > (allowFiles ? 24 : 2) * 1024 * 1024) throw new Error('Payload too large');
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new SyntaxError('Expected JSON object');
  return value;
};

export const sendJson = (res: http.ServerResponse, status: number, data: unknown) => {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
};

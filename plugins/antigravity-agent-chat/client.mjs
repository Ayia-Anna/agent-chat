import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export async function localCall(role, endpoint, body) {
  const url = new URL(process.env.AGENT_CHAT_SERVER_URL || 'http://127.0.0.1:' + (process.env.AGENT_CHAT_PORT || '43120'));
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) throw Error('Expected local service');
  const dir = process.env.AGENT_CHAT_CREDENTIAL_DIR || path.join(os.homedir(), '.agent-chat', 'private');
  const token = process.env['AGENT_CHAT_' + role.toUpperCase() + '_TOKEN'] ||
    JSON.parse(fs.readFileSync(path.join(dir, 'service-' + url.port + '.json'), 'utf8'))[role];
  if (!token) throw Error('No local credentials');
  return fetch(url.origin + endpoint, {
    method: body ? 'POST' : 'GET', redirect: 'error',
    signal: AbortSignal.timeout(role === 'hook' ? 1500 : 5000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type':'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

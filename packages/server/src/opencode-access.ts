import fs from 'node:fs';
import { writePrivate } from './credentials.ts';
import type { OpenCodeAdapter } from './adapters/opencode.ts';

export function localEndpoint(value: unknown) {
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(value) ||
    Number(value.split(':')[2].replace('/','')) > 65535) throw new RangeError('仅支持 http://127.0.0.1:端口');
  return new URL(value).origin;
}

export async function verifyAccess(endpoint: string, kind: unknown, value: unknown) {
  localEndpoint(endpoint);
  if (typeof value !== 'string' || !value.length || value.length > 4096 || !['password','pair'].includes(String(kind)))
    throw new RangeError('请输入密码或配对码');
  const options = () => ({redirect:'error' as const, signal:AbortSignal.timeout(4000)});
  try {
    let password = value;
    if (kind === 'pair') {
      if (!/^[\w-]+$/.test(value)) throw Error();
      const res = await fetch(endpoint + '/auth/connect/' + value, {...options(),headers:{Accept:'application/json'}});
      if (!res.ok) throw Error();
      password = (await res.json() as {token:string}).token;
      if (!password || typeof password !== 'string') throw Error();
    }
    const auth = 'Basic ' + Buffer.from('opencode:' + password).toString('base64');
    const info = await fetch(endpoint + '/api/info', {...options(),headers:{Authorization:auth}});
    if (!info.ok || !(await info.json() as {version:string}).version) throw Error();
    return auth;
  } catch { throw new RangeError('OpenCode 验证失败，请检查端口、密码或配对码有效期'); }
}

export function configureAccess(adapter: OpenCodeAdapter, file?: string) {
  if (file && fs.existsSync(file)) {
    const {endpoint,auth} = JSON.parse(fs.readFileSync(file,'utf8'));
    adapter.configure(localEndpoint(endpoint), auth);
  }
  let busy = false;
  return async (method: string, body: Record<string,unknown>, hasBindings: () => boolean) => {
    if (method === 'GET') return adapter.access;
    if (busy) throw new RangeError('正在验证，请稍后再试');
    busy = true;
    try {
      const endpoint = method === 'DELETE' ? adapter.access.endpoint : localEndpoint(body.endpoint);
      const auth = method === 'DELETE' ? null : await verifyAccess(endpoint, body.kind, body.value);
      if (endpoint !== adapter.access.endpoint && hasBindings()) throw new RangeError('更换地址前请先撤销已有的 OpenCode 绑定');
      if (file) writePrivate(file,{endpoint,auth});
      adapter.configure(endpoint,auth);
      return adapter.access;
    } finally { busy = false; }
  };
}

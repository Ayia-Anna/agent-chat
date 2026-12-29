import { appendFileSync, lstatSync, renameSync } from 'node:fs';
import path from 'node:path';
import type { ProductId } from '@agent-chat/shared';

export type ProcessContext = { product?: ProductId; deliveryId?: string };

const signals: [string, RegExp][] = [
  ['unavailable', /ENOENT|not found|cannot find|missing binary/i],
  ['permissions', /EACCES|EPERM|access denied|permission denied/i],
  ['auth', /unauthorized|forbidden|authentication|\b(?:401|403)\b/i],
  ['quota', /rate limit|quota|\b429\b/i],
  ['timeout', /timed? ?out/i],
  ['network', /ECONN(?:RESET|REFUSED)|EPIPE|ENOTFOUND|fetch failed/i],
  ['protocol', /protocol|json.?rpc|invalid (?:json|request)|parse error|method not found/i],
  ['configuration', /configuration|unknown (?:option|argument)|unexpected argument/i],
];

// A subprocess can write arbitrary credentials, paths or prompt text. Retain
// only a bounded tail in memory; persist fixed diagnostics, never raw lines.
export function processErrors(env: NodeJS.ProcessEnv, context?: ProcessContext) {
  let tail = Buffer.alloc(0);
  let recorded = false;
  const db = env.AGENT_CHAT_DB;
  return {
    append(bytes: Buffer) {
      if (recorded || !db || db === ':memory:') return;
      const end = bytes.subarray(-4096);
      tail = Buffer.concat([tail.subarray(Math.max(0, tail.length + end.length - 4096)), end]);
    },
    record(reason: 'exit' | 'pipe' | 'timeout' | 'spawn' | 'frame_limit', code?: number | null) {
      if (recorded || !db || db === ':memory:') return;
      recorded = true;
      try {
        const text = tail.toString('utf8');
        const categories = signals.filter(([, re]) => re.test(text)).map(([label]) => label);
        const id = context?.deliveryId;
        const line = JSON.stringify({
          at: new Date().toISOString(),
          product: context?.product,
          deliveryId: id && /^del_[0-9a-f]{12}$/.test(id) ? id : undefined,
          reason,
          code,
          categories,
        });
        const file = path.join(path.dirname(db), 'adapter-errors.jsonl');
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat && !stat.isFile()) return;
        if (stat && stat.size >= 256 * 1024) renameSync(file, file + '.1');
        appendFileSync(file, line + '\n', { mode: 0o600 });
      } catch {
        // Diagnostics must never affect delivery, including during a concurrent rotation.
      }
    },
  };
}

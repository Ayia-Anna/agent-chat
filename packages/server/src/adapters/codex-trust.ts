import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { folderSetKey } from '../project-folders.ts';
import type { Client } from './codex-client.ts';

type Projects = Record<string, { trust_level?: string }>;
type Settings = { projects?: Projects | null };
type Snapshot = {
  config: Settings;
  layers?: Array<{ name: { type: string }; version: string; config: Settings }>;
};

function level(projects: Projects | null | undefined, cwd: string) {
  const key = folderSetKey([cwd]);
  const matches = Object.entries(projects ?? {}).filter(([dir]) => folderSetKey([dir]) === key);
  return (
    matches.find(([, v]) => v?.trust_level === 'untrusted')?.[1].trust_level ??
    matches.find(([, v]) => v?.trust_level)?.[1].trust_level
  );
}

// Desktop derives its next default sandbox from the primary cwd. Never
// write a whole config snapshot or promote an explicitly untrusted path.
export async function ensureCodexTrust(client: Pick<Client, 'call'>, cwd: string) {
  if (!path.isAbsolute(cwd) || path.parse(cwd).root === cwd) return 'unsupported';
  // Different workers can both pass Codex's expectedVersion check before
  // either config rename. Serialize only missing entries in a separate DB.
  let lock: DatabaseSync | undefined;
  try {
    for (let i = 0; i < 4; i++) {
      const { config, layers } = await client.call<Snapshot>('config/read', { includeLayers: true });
      const user = layers?.find((layer) => layer.name.type === 'user');
      const states = [level(config.projects, cwd), level(user?.config.projects, cwd)];
      if (states.includes('untrusted')) return 'untrusted';
      if (states.includes('trusted')) return 'trusted';
      if (!user?.version || states.some(Boolean)) return 'unsupported';
      if (!lock) {
        lock = new DatabaseSync(path.join(os.tmpdir(), 'agent-chat-codex-trust.sqlite'));
        for (let retry = 0; ; retry++) {
          try {
            lock.exec('BEGIN IMMEDIATE');
            break;
          } catch (error) {
            if (retry >= 200 || (error as { errcode?: number }).errcode !== 5) throw error;
            await delay(100);
          }
        }
        continue; // Always read a fresh config version inside the lock.
      }
      try {
        const result = await client.call<{ status: string }>('config/batchWrite', {
          expectedVersion: user.version,
          reloadUserConfig: false,
          edits: [
            { keyPath: 'projects', value: { [cwd]: { trust_level: 'trusted' } }, mergeStrategy: 'upsert' },
          ],
        });
        if (result.status === 'ok') return 'registered';
        return 'unsupported';
      } catch (error) {
        if (i === 3 || !(error instanceof Error && /version|conflict|changed|modified/i.test(error.message)))
          throw error;
      }
    }
    return 'unsupported';
  } finally {
    lock?.close();
  }
}

import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { ensureCodexTrust } from '../packages/server/src/adapters/codex-trust.ts';

const cwd = path.resolve('workspace A.1');
test('Codex trust merges just the primary directory and rechecks concurrent changes', async () => {
  let version = 0;
  let registered = false;
  const client = {
    async call<T>(method: string, args: Record<string, unknown>): Promise<T> {
      if (method === 'config/read') {
        const config = {
          projects: {
            [cwd + '-other']: { trust_level: 'trusted' },
            ...(registered ? { [cwd]: { trust_level: 'trusted' } } : {}),
          },
        };
        return { config, layers: [{ name: { type: 'user' }, config, version: String(version) }] } as T;
      }
      assert.equal(method, 'config/batchWrite');
      assert.deepEqual(args, {
        expectedVersion: String(version),
        reloadUserConfig: false,
        edits: [
          { keyPath: 'projects', mergeStrategy: 'upsert', value: { [cwd]: { trust_level: 'trusted' } } },
        ],
      });
      if (!version++) throw Error('config version conflict');
      registered = true;
      return { status: 'ok' } as T;
    },
  };
  assert.equal(await ensureCodexTrust(client, cwd), 'registered');
  assert.equal(await ensureCodexTrust(client, cwd + path.sep), 'trusted');
  assert.equal(version, 2);
});

test('Codex trust respects explicit distrust and skips volume roots and incomplete snapshots', async () => {
  const calls: string[] = [];
  const client = {
    async call<T>(method: string): Promise<T> {
      calls.push(method);
      return { config: { projects: { [cwd]: { trust_level: 'untrusted' } } } } as T;
    },
  };
  assert.equal(await ensureCodexTrust(client, path.parse(cwd).root), 'unsupported');
  assert.equal(await ensureCodexTrust(client, cwd), 'untrusted');
  assert.equal(await ensureCodexTrust(client, cwd + '-other'), 'unsupported');
  assert.deepEqual(calls, ['config/read', 'config/read']);
});

test('simultaneous Codex workers preserve both registrations even with non-atomic config writes', async () => {
  let projects: Record<string, unknown> = {};
  const client = {
    async call<T>(method: string, args: Record<string, unknown>): Promise<T> {
      if (method === 'config/read')
        return {
          config: { projects },
          layers: [{ name: { type: 'user' }, config: { projects }, version: '1' }],
        } as T;
      const snapshot = { ...projects, ...(args.edits as { value: Record<string, unknown> }[])[0].value };
      await new Promise((resolve) => setTimeout(resolve, 20));
      projects = snapshot;
      return { status: 'ok' } as T;
    },
  };
  await Promise.all([ensureCodexTrust(client, cwd), ensureCodexTrust(client, cwd + '-second')]);
  assert.deepEqual(Object.keys(projects).sort(), [cwd, cwd + '-second']);
});

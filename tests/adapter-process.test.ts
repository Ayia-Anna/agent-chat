import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { BinaryCache } from '../packages/server/src/adapters/binary-cache.ts';
import { CodexReaders } from '../packages/server/src/adapters/codex-readers.ts';
import { openDiscovery } from '../packages/server/src/adapters/process.ts';

function scratch(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ac-process-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('binary lookup joins concurrent requests and re-probes deleted, changed and expired entries', async (t) => {
  const file = path.join(scratch(t), 'agent');
  writeFileSync(file, '');
  const cache = new BinaryCache();
  let calls = 0;
  const lookup = async () => {
    calls++;
    return file;
  };
  await Promise.all([cache.resolve('a', lookup), cache.resolve('a', lookup)]);
  assert.equal(await cache.resolve('a', lookup), file);
  assert.equal(calls, 1);
  await cache.resolve('b', lookup);
  assert.equal(calls, 2);
  t.mock.method(Date, 'now', () => 9_000_000_000_000);
  await cache.resolve('b', lookup);
  assert.equal(calls, 3);
  rmSync(file);
  assert.equal(await cache.resolve('b', async () => null), null);
  assert.equal(await cache.resolve('b', lookup), null);
  cache.invalidate();
  assert.equal(await cache.resolve('b', lookup), file);
  assert.equal(calls, 4);
});

test('Codex readers share startup, query fresh turns, rotate on account/config changes and idle close', async (t) => {
  const home = scratch(t);
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  });
  let startups = 0,
    calls = 0,
    closed = 0,
    usable = true;
  const pool = new CodexReaders(
    () => ({
      initialize: async () => {
        startups++;
      },
      usable: () => usable,
      close: async () => {
        closed++;
      },
      call: async <T>() => ++calls as T,
    }),
    30,
  );
  t.after(() => pool.close());
  const query = () => pool.read(process.execPath, (c) => c.call<number>('thread/list', {}));
  assert.deepEqual(await Promise.all([query(), query()]), [1, 2]);
  assert.equal(startups, 1);
  writeFileSync(path.join(home, 'auth.json'), '{}');
  await query();
  assert.equal(startups, 2);
  await assert.rejects(
    pool.read(process.execPath, async (c) => {
      writeFileSync(path.join(home, 'config.toml'), '');
      return c.call('thread/list', {});
    }),
    /账号/,
  );
  assert.equal(closed, 2);
  await assert.rejects(
    pool.read(process.execPath, (c) => c.call('turn/start', {})),
    /只读/,
  );
  assert.equal(calls, 4);
  usable = false;
  await assert.rejects(query(), /连接/);
  usable = true;
  await query();
  assert.equal(startups, 5);
  await wait(80);
  assert.equal(closed, startups);
});

test('replacing a Codex reader cannot interrupt another active query', async () => {
  let releases = 0;
  const pool = new CodexReaders(() => ({
    initialize: async () => {},
    usable: () => true,
    close: async () => {
      releases++;
    },
    call: async <T>() => 1 as T,
  }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = pool.read(process.execPath, () => gate);
  await pool.read(process.execPath + '.next', (c) => c.call('thread/list', {}));
  assert.equal(releases, 0);
  release();
  await slow;
  assert.equal(releases, 1);
  await pool.close();
  assert.equal(releases, 2);
});

test('subprocess diagnostics include exit status and bounded classifications without raw stderr', async (t) => {
  const root = scratch(t);
  const client = openDiscovery(
    process.execPath,
    [
      '-e',
      `
    process.stderr.write('quota ' + 'A'.repeat(8192) + ' protocol failure\\nBearer raw-token\\nprivate prompt', () => process.exit(7));
  `,
    ],
    {
      env: { ...process.env, AGENT_CHAT_DB: path.join(root, 'db.sqlite') },
      product: 'codex',
      deliveryId: 'del_0123456789ab',
    },
  );
  try {
    assert.equal(await client.wait(1), null);
    const raw = readFileSync(path.join(root, 'adapter-errors.jsonl'), 'utf8');
    const entry = JSON.parse(raw);
    assert.equal(entry.deliveryId, 'del_0123456789ab');
    assert.equal(entry.product, 'codex');
    assert.equal(entry.code, 7);
    assert.deepEqual(entry.categories, ['protocol']);
    assert.doesNotMatch(raw, /quota|raw-token|private|AAAA|Bearer/);
  } finally {
    await client.close();
  }
});

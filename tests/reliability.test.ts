import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { runWorktreeTests } from '../packages/server/src/worktree-tests.ts';
import { writePrivate } from '../packages/server/src/credentials.ts';
import {
  openDatabase,
  initSchema,
  RoomStore,
  RoomScheduler,
  AdapterRegistry,
  AgentChatMcpHandler,
  createHttpServer,
} from '../packages/server/src/index.ts';

function sandbox(t: import('node:test').TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('migration preserves v0 rows and refuses future schema', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO preferences VALUES('probe','true','test'); PRAGMA user_version=0");
  initSchema(db);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 5);
  db.exec('DROP TABLE isolated_sessions; PRAGMA user_version=1');
  initSchema(db);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 5);
  assert.equal(db.prepare('SELECT count(*) n FROM isolated_sessions').get()?.n, 0);
  assert.equal(db.prepare('SELECT value_json FROM preferences').get()?.value_json, 'true');
  db.exec('PRAGMA user_version=999');
  assert.throws(() => initSchema(db));
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 999);
});

test('credential write creates private parent and retries temporary rename contention', (t) => {
  const file = path.join(sandbox(t), 'private', 'credentials.json');
  const rename = fs.renameSync;
  let count = 0;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (++count < 3) throw Object.assign(Error('busy'), { code: 'EPERM' });
    rename(from, to);
  });
  writePrivate(file, { test: 1 });
  assert.equal(count, 3);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['credentials.json']);
});

test('timed-out test runner reaps the nested child', async (t) => {
  const dir = sandbox(t);
  const suite = path.join(dir, 'hang.test.cjs');
  fs.writeFileSync(
    suite,
    `const p=require('node:child_process').spawn(process.execPath,
    ['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});
    require('node:fs').writeFileSync('child.pid',String(p.pid));`,
  );
  await assert.rejects(runWorktreeTests(dir, suite, 2000), /超时/);
  const pid = Number(fs.readFileSync(path.join(dir, 'child.pid'), 'utf8'));
  await sleep(200);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('stdio MCP correlates out-of-order calls without replay on lost response', async (t) => {
  let count = 0,
    active = 0,
    peak = 0;
  const app = http.createServer(async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    const { id } = JSON.parse(body);
    count++;
    peak = Math.max(peak, ++active);
    await sleep(id === 1 ? 180 : 30);
    active--;
    if (id === 3) {
      res.destroy();
      return;
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { id } }));
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    app.close();
  });
  const address = app.address();
  assert.ok(address && typeof address === 'object');
  const child = spawn(process.execPath, ['packages/server/src/cli.ts', 'mcp'], {
    windowsHide: true,
    env: {
      ...process.env,
      AGENT_CHAT_MCP_TOKEN: 'fixture',
      AGENT_CHAT_SERVER_URL: 'http://127.0.0.1:' + address.port,
    },
  });
  const lines = [1, 2, 3, 4, 5].map((id) =>
    JSON.stringify({ id, method: 'tools/call', params: { name: 'room_ask' } }),
  );
  child.stdin.end(lines.join('\n') + '\n');
  let text = '';
  for await (const data of child.stdout) text += data;
  const replies = text
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
  assert.equal(count, 5);
  assert.ok(peak >= 2 && peak <= 4);
  assert.deepEqual(replies.map((r) => r.id).sort(), [1, 2, 3, 4, 5]);
  assert.match(replies.find((r) => r.id === 3).error.message, /结果未知/);
});

test('slow SSE readers do not block 16 MiB upload or keep subscriptions after disconnect', async (t) => {
  const db = openDatabase(':memory:');
  const store = new RoomStore(db),
    adapters = new AdapterRegistry();
  const scheduler = new RoomScheduler(store, adapters);
  const room = store.createRoom({ name: 'large', projectName: '', budgetTotal: 1, mode: 'demo' });
  const listen = store.onEvent.bind(store);
  let subscriptions = 0;
  store.onEvent = (fn) => {
    const off = listen(fn);
    subscriptions++;
    return () => {
      subscriptions--;
      off();
    };
  };
  const app = createHttpServer(store, scheduler, adapters, new AgentChatMcpHandler(store, scheduler), {
    port: 0,
  });
  const { url } = await app.listen();
  const headers = { Authorization: 'Bearer ' + app.bearerToken, 'Content-Type': 'application/json' };
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await app.close();
    db.close();
  });
  const base = url + '/v1/rooms/' + room.id;
  const readers = await Promise.all(
    Array.from({ length: 4 }, () =>
      fetch(base + '/events?after=latest', { headers, signal: controller.signal }),
    ),
  );
  assert.ok(readers.every((r) => r.ok));
  for (let i = 0; i < 100; i++) store.emitEvent(room.id, 'load', { text: 'x'.repeat(32000) });
  const size = 16 * 1024 * 1024;
  const res = await fetch(base + '/messages', {
    headers,
    method: 'POST',
    body: JSON.stringify({
      mode: 'post_only',
      text: 'file',
      attachments: [{ name: 'sample.bin', data: Buffer.alloc(size).toString('base64') }],
    }),
  });
  assert.equal(res.status, 201);
  await res.text();
  assert.equal(db.prepare('SELECT size FROM message_files').get()?.size, size);
  controller.abort();
  for (let i = 0; i < 50 && subscriptions; i++) await sleep(30);
  assert.equal(subscriptions, 0);
});

test('Sidecar uses custom binary and sends exactly one notification per receipt', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-sidecar-'));
  // Use node as a stand-in executable, so "send-message" is our local script.
  fs.writeFileSync(
    path.join(dir, 'send-message'),
    `
    const fs=require('node:fs');
    const args=process.argv.slice(2);
    const target=args.at(-2);
    fs.writeFileSync(target+'.json',JSON.stringify(args));
    setTimeout(()=>{},target==='session_a'?400:10);`,
  );
  const queue = ['a', 'b'];
  const receipts: string[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.url?.endsWith('/next')) {
      const id = queue.shift();
      if (!id) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.end(
        JSON.stringify({
          deliveryId: 'del_' + id,
          bindingId: 'bind_' + id,
          receipt: 'receipt_' + id,
          conversationId: 'session_' + id,
          model: id === 'b' ? 'flash' : undefined,
        }),
      );
    } else {
      let data = '';
      for await (const part of req) data += part;
      const ack = JSON.parse(data);
      if (ack.ok) receipts.push(ack.receipt);
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const child = spawn(
    process.execPath,
    [path.resolve('plugins/antigravity-agent-chat/sidecars/bridge/bridge-sidecar.mjs')],
    {
      cwd: dir,
      windowsHide: true,
      env: {
        ...process.env,
        AGENT_CHAT_AGENTAPI: process.execPath,
        ANTIGRAVITY_LS_ADDRESS: 'test',
        AGENT_CHAT_SIDECAR_TOKEN: 'fixture',
        AGENT_CHAT_SERVER_URL: 'http://127.0.0.1:' + address.port,
      },
    },
  );
  t.after(async () => {
    server.close();
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        child.once('close', () => resolve());
        child.kill();
      });
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  for (let i = 0; i < 100 && receipts.length < 2; i++) await sleep(50);
  assert.deepEqual(receipts, ['receipt_b', 'receipt_a']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'session_a.json'), 'utf8'))[0], 'session_a');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'session_b.json'), 'utf8')).slice(0, 3), [
    '--as-user',
    '--model=flash',
    'session_b',
  ]);
});

test('v2 blobs migrate atomically to disk, survive reopen and rollback only removes fresh managed files', (t) => {
  const file = path.join(sandbox(t), 'chat.sqlite');
  const db = openDatabase(file);
  const store = new RoomStore(db),
    scheduler = new RoomScheduler(store, new AdapterRegistry());
  const roomId = store.createRoom({ mode: 'demo', name: 'files', projectName: '' }).id;
  const post = () =>
    scheduler.sendMessage({
      roomId,
      mode: 'post_only',
      text: 'files',
      attachments: [{ name: 'same.txt', data: 'YWJj' }],
    });
  let doomed = '';
  assert.throws(
    () =>
      store.transaction(() => {
        doomed = post().message!.attachments![0].path!;
        throw Error('rollback');
      }),
    /rollback/,
  );
  assert.ok(doomed && !fs.existsSync(doomed));
  const id = scheduler.sendMessage({ roomId, mode: 'post_only', text: 'legacy' }).message!.id;
  db.exec(
    'DROP TABLE message_files; CREATE TABLE message_files(id TEXT PRIMARY KEY,message_id TEXT,name TEXT,size INTEGER,mime TEXT,content BLOB);PRAGMA user_version=2;',
  );
  const insert = db.prepare(
    "INSERT INTO message_files VALUES (?,?,'same.txt',3,'application/octet-stream',?)",
  );
  insert.run('file1', id, Buffer.from('abc'));
  insert.run('file2', id, Buffer.from('def'));
  db.close();
  const migrated = openDatabase(file);
  assert.equal(
    migrated.prepare("SELECT count(*) n FROM pragma_table_info('message_files') WHERE name='content'").get()
      ?.n,
    0,
  );
  const paths = new RoomStore(migrated).getMessage(id)!.attachments!.map((f) => f.path!);
  assert.equal(new Set(paths).size, 2);
  assert.deepEqual(
    paths.map((p) => fs.readFileSync(p, 'utf8')),
    ['abc', 'def'],
  );
  migrated.close();
  const reopened = openDatabase(file);
  try {
    assert.deepEqual(
      new RoomStore(reopened).getMessage(id)!.attachments!.map((f) => f.path),
      paths,
    );
    assert.equal(reopened.prepare('pragma integrity_check').get()?.integrity_check, 'ok');
  } finally {
    reopened.close();
  }
});

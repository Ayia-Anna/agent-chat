import { runTurn } from './turn-jobs.ts';
import { RoomJournal } from './journal.ts';
import path from 'node:path';
import fs from 'node:fs';
import { openDatabase } from './db.ts';
import { RoomStore } from './store.ts';
import { RoomScheduler } from './scheduler.ts';
import { AdapterRegistry } from './adapters/registry.ts';
import { forwardMcp, privateDirectory, secureDirectory, writePrivate } from './credentials.ts';
import { AgentChatMcpHandler } from './mcp.ts';
import { createHttpServer } from './http.ts';
import { seedDemoWorkspace } from './seed.ts';

const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
const defaultDb = path.join(repoRoot, '.agent-chat-data', 'agent-chat.sqlite');
const defaultWebDist = path.join(repoRoot, 'apps', 'web', 'dist');

async function main() {
  const cmd = process.argv[2] || 'server';
  if (cmd === 'turn') return runTurn();
  if (cmd === 'mcp') return forwardMcp();
  const dbPath = process.env.AGENT_CHAT_DB || defaultDb;
  process.env.AGENT_CHAT_DB = dbPath;
  if (cmd === 'backup') {
    const { DatabaseSync, backup } = await import('node:sqlite');
    const original = new DatabaseSync(dbPath, { readOnly: true });
    // An upgrade keeps the live database. Only rollback replaces it with a
    // previous snapshot, which would discard writes from an active worker.
    if (
      process.argv[4] === '--rollback' &&
      original
        .prepare(
          "SELECT 1 FROM deliveries WHERE state IN ('pending','submitting','running','waiting_approval','accepted','queued_not_woken')",
        )
        .get()
    )
      throw Error('仍有在途投递，无法回滚数据库');
    await backup(original, process.argv[3]);
    original.close();
    const snapshot = new DatabaseSync(process.argv[3], { readOnly: true });
    if (snapshot.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
      throw Error('快照验证失败');
    snapshot.close();
    return;
  }
  if (cmd === 'check-migration') {
    // Probe a disposable copy so migration never leaves attachments in the install folder.
    const temp = fs.mkdtempSync(path.join(path.dirname(dbPath), 'probe-'));
    try {
      const probe = path.join(temp, 'test.sqlite');
      if (fs.existsSync(dbPath)) fs.copyFileSync(dbPath, probe);
      const candidate = openDatabase(probe);
      try {
        if (candidate.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
          throw Error('迁移验证失败');
      } finally {
        candidate.close();
      }
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
    return;
  }
  const db = openDatabase(dbPath);
  const store = new RoomStore(db);
  const { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: csrf } = process.env;
  const adapters = new AdapterRegistry(address && csrf ? { address, csrf } : null, true);
  const journal = new RoomJournal(store, path.resolve(dbPath) + '.history');
  const scheduler = new RoomScheduler(store, adapters, journal, true);
  const mcp = new AgentChatMcpHandler(store, scheduler);

  if (cmd === 'probe') {
    const connectors = await adapters.probeAll(store, false);
    console.log(JSON.stringify({ dbPath, connectors }, null, 2));
    return;
  }

  const port = Number(process.env.AGENT_CHAT_PORT || '43120');
  const staticDir = fs.existsSync(defaultWebDist) ? defaultWebDist : null;
  const dir = privateDirectory();
  secureDirectory(dir);
  const app = createHttpServer(store, scheduler, adapters, mcp, {
    host: '127.0.0.1',
    port,
    staticDir,
    credentialDir: dir,
    mcpToken: process.env.AGENT_CHAT_MCP_TOKEN,
    hookToken: process.env.AGENT_CHAT_HOOK_TOKEN,
    sidecarToken: process.env.AGENT_CHAT_SIDECAR_TOKEN,
  });

  // A second CLI, stdio MCP host or failed port bind must not reconcile a running server.
  const info = await app.listen();
  writePrivate(path.join(dir, 'service-' + info.port + '.json'), {
    mcp: app.mcpToken,
    sidecar: app.sidecarToken,
    hook: app.hookToken,
  });
  seedDemoWorkspace(store);
  await journal.start();
  const rec = scheduler.reconcileOnStartup();
  mcp.collectReplies(dir, info.port);
  console.log(`[Agent Chat Server] Listening on ${info.url}`);
  console.log(`[Agent Chat Server] SQLite WAL DB: ${dbPath}`);
  console.log(`[Agent Chat Server] Startup reconciled unknown deliveries: ${rec.markedUnknown}`);
  console.log(`[Agent Chat Server] Static Web UI: ${staticDir ?? 'not built yet (use npm run dev:web)'}`);

  let polling: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let exiting = false,
    dirty = false;
  function schedule(ms: number) {
    clearTimeout(timer);
    if (!exiting) timer = setTimeout(poll, ms);
  }
  function poll() {
    if (polling || exiting) return;
    dirty = false;
    mcp.collectReplies(dir, info.port);
    polling = scheduler
      .pollNativeReplies()
      .then((active) => {
        // Keep a slower sweep for deadlines and receipts from other processes.
        schedule(active || dirty ? 3000 : 15000);
      })
      .catch(() => {
        console.error('原生会话对账失败');
        schedule(3000);
      })
      .finally(() => {
        polling = undefined;
      });
  }
  const unsubscribe = store.onEvent(() => {
    if (dirty || exiting) return;
    dirty = true;
    if (!polling) schedule(3000);
  });
  schedule(3000);
  const shutdown = async () => {
    if (exiting) return;
    exiting = true;
    scheduler.detach();
    unsubscribe();
    clearTimeout(timer);
    await polling;
    await adapters.codex.closeReaders();
    await app.close();
    await scheduler.drain();
    await journal.close();
    db.close();
    process.exit(0);
  };
  if (process.env.AGENT_CHAT_DESKTOP === '1') {
    process.stdin.once('end', shutdown);
    process.stdin.once('data', () => void shutdown());
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

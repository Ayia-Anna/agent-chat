import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { codexClient } from './codex-rpc.ts';

type Client = Pick<ReturnType<typeof codexClient>, 'initialize' | 'call' | 'close' | 'usable'>;
interface Reader {
  key: string;
  client: Client;
  ready: Promise<void>;
  expires: number;
  users: number;
  timer?: NodeJS.Timeout;
}

function readScope(binary: string) {
  const home = process.env.CODEX_HOME || path.join(homedir(), '.codex');
  const digest = createHash('sha256');
  digest.update(JSON.stringify([home, binary, process.env.OPENAI_API_KEY, process.env.OPENAI_BASE_URL]));
  for (const file of [binary, path.join(home, 'auth.json'), path.join(home, 'config.toml')]) {
    const stat = statSync(file, { throwIfNoEntry: false, bigint: true });
    digest.update(stat ? '\n' + String(stat.ino) + ':' + stat.size + ':' + stat.mtimeNs : '\n-');
  }
  return digest.digest('hex');
}

// One current reader per adapter. Never cache thread contents or reuse a reader
// to submit, resume, interrupt or create anything. Each request still performs
// its own currentAccountOnly query and exact message/turn checks.
export class CodexReaders {
  private current?: Reader;
  private readonly open: (binary: string) => Client;
  private readonly idleMs: number;

  constructor(open: (binary: string) => Client = codexClient, idleMs = 10_000) {
    this.open = open;
    this.idleMs = idleMs;
  }

  async close() {
    const reader = this.current;
    if (!reader) return;
    this.current = undefined;
    clearTimeout(reader.timer);
    // In-flight users keep the old connection until their final release.
    if (!reader.users) await reader.client.close(300);
  }

  async read<T>(binary: string, fn: (client: Pick<Client, 'call'>) => Promise<T>): Promise<T> {
    const key = readScope(binary);
    let reader = this.current;
    if (!reader || reader.key !== key || !reader.client.usable() || reader.expires <= Date.now()) {
      void this.close();
      const client = this.open(binary);
      reader = this.current = {
        key,
        client,
        users: 0,
        ready: client.initialize(),
        expires: Date.now() + 60_000,
      };
    }
    clearTimeout(reader.timer);
    reader.users++;
    try {
      await reader.ready;
      const { client } = reader;
      const result = await fn({
        call(method, params) {
          if (!['thread/list', 'thread/turns/list', 'thread/images/read'].includes(method))
            throw new RangeError('只读对账不支持此请求');
          return client.call(method, params);
        },
      });
      if (!client.usable() || readScope(binary) !== key) throw new Error('Codex 连接或账号已变化');
      return result;
    } catch (err) {
      if (this.current === reader) this.current = undefined;
      throw err;
    } finally {
      if (--reader.users === 0) {
        if (this.current !== reader) await reader.client.close(300);
        else
          reader.timer = setTimeout(() => {
            if (this.current === reader) void this.close();
          }, this.idleMs);
      }
    }
  }
}

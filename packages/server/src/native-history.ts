import { offlineTurns } from './adapters/antigravity-history.ts';
import fs from 'node:fs/promises';
import { openSync, closeSync, readSync, fstatSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RoomStore } from './store.ts';
import type { RoomMemberRecord } from '@agent-chat/shared';

async function existing(file: string, dir = false) {
  try {
    const st = await fs.lstat(file);
    return (dir ? st.isDirectory() : st.isFile()) ? file : null;
  } catch {
    return null;
  }
}

// Index rollout names only. Do not read native conversation bodies.
async function rolloutIndex(home: string) {
  const entries = new Map<string, string>();
  for (const base of ['archived_sessions', 'sessions']) {
    const folder = path.join(home, base);
    try {
      for await (const item of fs.glob('**/rollout-*.jsonl', { cwd: folder })) {
        const id = item.match(/-([\da-f-]{36})\.jsonl$/i)?.[1];
        if (id) entries.set(id, path.join(folder, item));
      }
    } catch {
      /* No local rollouts for this installation. */
    }
  }
  return entries;
}

export class NativeSessions {
  private index?: Promise<Map<string, string>>;
  private indexedAt = 0;
  private resolved = new Map<string, string>();
  private home: string;
  private codex: string;
  private store: RoomStore;
  constructor(store: RoomStore, home: string, codex: string) {
    this.store = store;
    this.home = home;
    this.codex = path.resolve(codex);
  }
  // Refresh on a roster rebuild so a thread created since the last scan is discoverable.
  invalidate() {
    this.index = undefined;
  }
  async describe(member: RoomMemberRecord) {
    const b = member.bindingId ? this.store.getBinding(member.bindingId) : null;
    const id = b?.nativeSessionId ?? null;
    let file: string | null = null,
      artifacts: string | null = null;
    if (b && !b.isDemo && id && /^[a-z0-9_-]+$/i.test(id)) {
      if (b.product === 'codex') {
        const known = this.resolved.get(id);
        if (known) file = await existing(known);
        if (!file) {
          if (!this.index || known || Date.now() - this.indexedAt > 60000) {
            this.indexedAt = Date.now();
            this.index = rolloutIndex(this.codex);
          }
          const rollout = (await this.index).get(id);
          if (rollout) file = await existing(rollout);
          if (file) this.resolved.set(id, file);
          else this.resolved.delete(id);
        }
      } else if (b.product === 'antigravity') {
        const root = path.join(this.home, '.gemini', 'antigravity');
        file = await existing(path.join(root, 'conversations', id + '.db'));
        artifacts = await existing(path.join(root, 'brain', id), true);
      } else if (b.product === 'opencode') {
        const root = process.env.XDG_DATA_HOME || path.join(this.home, '.local', 'share');
        file = await existing(path.join(root, 'opencode', 'opencode.db'));
      }
    }
    return {
      memberId: member.memberId,
      name: member.displayName,
      product: member.product,
      manager: member.isManager,
      nativeSessionId: id,
      nativeReadHint: !file
        ? null
        : b?.product === 'codex'
          ? 'JSONL response_item / message，按 role 读取 user 和 assistant 的正文。'
          : b?.product === 'antigravity'
            ? '优先通过 room_read_artifact 使用 nativeArtifactId 读取近期可见对话。离线解析仅尽力支持当前宿主版本。'
            : 'SQLite 按 session_id 筛选 session_message 的 user.data.text 与 session_part 的 text 类型正文。',
      nativeArtifactId: file ? 'native:' + member.memberId : null,
      threadUri:
        id && b?.product === 'codex' && !b.isDemo ? 'codex://threads/' + encodeURIComponent(id) : null,
      projectPath: b?.projectPath || null,
      nativeFile: file,
      nativeDirectory: file ? path.dirname(file) : null,
      sharedDatabase: b?.product === 'opencode',
      artifactsDirectory: artifacts,
    };
  }
}
export type NativeEntry = Awaited<ReturnType<NativeSessions['describe']>>;
type Turn = { role: string; text: string };
const maxBytes = 1024 * 1024;

// Read a bounded tail, discarding incomplete JSONL lines and tool events.
function codexTurns(file: string): Turn[] {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const bytes = Buffer.alloc(size - start);
    const lines = bytes.toString('utf8', 0, readSync(fd, bytes, 0, bytes.length, start)).split('\n');
    if (start) lines.shift();
    const turns: Turn[] = [];
    for (const line of lines) {
      if (!line) continue;
      try {
        const { type, payload: p } = JSON.parse(line);
        if (
          type !== 'response_item' ||
          p?.type !== 'message' ||
          !['user', 'assistant'].includes(p.role) ||
          !Array.isArray(p.content)
        )
          continue;
        const text = p.content
          .filter((c: { type: string }) => ['input_text', 'output_text'].includes(c.type))
          .map((c: { text: string }) => c.text)
          .join('\n');
        if (text) turns.push({ role: p.role, text });
      } catch {
        /* The writer can still be appending the last event. */
      }
    }
    return turns;
  } finally {
    closeSync(fd);
  }
}

function databaseTurns(entry: NativeEntry, file: string): Turn[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=50');
    if (entry.product === 'opencode') {
      return (
        db
          .prepare(
            `SELECT m.type role, substr(json_extract(CASE WHEN m.type='user' THEN m.data ELSE p.data END,'$.text'),1,8193) text
        FROM session_message m LEFT JOIN session_part p ON m.type='assistant' AND p.message_id=m.id AND p.session_id=m.session_id AND p.type='text'
        WHERE m.session_id=? AND (m.type='user' OR p.message_id IS NOT NULL)
        ORDER BY m.seq DESC,p.ordinal DESC LIMIT 8`,
          )
          .all(entry.nativeSessionId) as Turn[]
      ).reverse();
    }
    return offlineTurns(db, maxBytes);
  } finally {
    db.close();
  }
}

export function nativeHistory(entry: NativeEntry) {
  const file = entry.nativeFile;
  if (!file || !entry.nativeSessionId) return { ok: false, error: '未找到本机会话文件' };
  try {
    if (!lstatSync(file).isFile()) throw Error('Missing file');
    const turns = (entry.product === 'codex' ? codexTurns(file) : databaseTurns(entry, file))
      .filter((t) => typeof t.text === 'string' && t.text.trim())
      .slice(-8);
    if (!turns.length)
      return {
        ok: false,
        error:
          entry.product === 'antigravity'
            ? '未识别到近期正文，可能为宿主格式变化或没有可见消息'
            : '近期没有可识别的可见对话',
      };
    return {
      ok: true,
      nativeSessionId: entry.nativeSessionId,
      recent: turns.map(({ role, text }) => ({
        role,
        text: text.slice(0, 8192),
        truncated: text.length > 8192,
      })),
    };
  } catch {
    return { ok: false, error: '原生会话暂不可读或格式不支持' };
  }
}

import { saveFile, currentSize, fileBytes } from './file-store.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Attachment } from '@agent-chat/shared';

// Only host tool adapters can supply this association. JSON/MCP clients cannot.
export const toolPath = Symbol('native output');
export type Upload = { name: string; data: string; [toolPath]?: string };
export { MAX_FILES, MAX_BYTES } from '@agent-chat/shared/files';
import { MAX_FILES, MAX_BYTES, validAttachmentName } from '@agent-chat/shared/files';
export function detect(bytes: Buffer) {
  const head = bytes.subarray(0, 16).toString('hex');
  if (head.startsWith('255044462d')) return 'application/pdf';
  if (head.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (head.startsWith('ffd8ff')) return 'image/jpeg';
  if (/^47494638(37|39)61/.test(head)) return 'image/gif';
  if (head.startsWith('52494646') && head.slice(16, 24) === '57454250') return 'image/webp';
  if (head.slice(8, 16) === '66747970') return 'video/mp4';
  if (head.startsWith('1a45dfa3')) return 'video/webm';
  return 'application/octet-stream';
}

export function decodeFiles(raw: unknown) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_FILES) throw new RangeError('附件数量无效');
  let size = 0;
  return raw.map((item) => {
    if (
      !validAttachmentName(item?.name) ||
      typeof item.data !== 'string' ||
      !item.data ||
      item.data.length > Math.ceil(MAX_BYTES / 3) * 4
    )
      throw new RangeError('附件格式无效');
    // Buffer.from accepts whitespace, URL alphabet and non-zero padding bits.
    // Validate the alphabet and re-encode only the final quartet.
    const data = item.data;
    if (
      data.length % 4 ||
      /[^A-Za-z0-9+/=]/.test(data) ||
      (data.indexOf('=') !== -1 && data.indexOf('=') < data.length - 2)
    )
      throw new RangeError('附件格式无效');
    const bytes = Buffer.from(data, 'base64');
    size += bytes.length;
    if (size > MAX_BYTES || bytes.subarray((data.length / 4 - 1) * 3).toString('base64') !== data.slice(-4))
      throw new RangeError('附件过大或数据损坏');
    return {
      name: item.name as string,
      origin: (item as Upload)[toolPath],
      bytes,
      mime: detect(bytes),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
}

export type DecodedFile = ReturnType<typeof decodeFiles>[number] & { reference?: string };

export function attach(db: DatabaseSync, messageId: string, files: DecodedFile[]) {
  if (!files.length) return;
  for (const f of files)
    saveFile(db, messageId, randomUUID(), f.name, f.mime, f.bytes, f.sha256, false, f.origin, f.reference);
}

export function attachments(db: DatabaseSync, ids: string[]) {
  const map = new Map<string, Attachment[]>();
  const rows = db
    .prepare(
      'SELECT id,message_id,name,mime,size,path,native FROM message_files WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY rowid',
    )
    .all(JSON.stringify(ids));
  for (const r of rows) {
    const key = String(r.message_id);
    const files = map.get(key) ?? [];
    files.push({
      id: String(r.id),
      name: String(r.name),
      mime: String(r.mime),
      size: currentSize({path: String(r.path), size: Number(r.size), native: Number(r.native)}),
      path: String(r.path),
    });
    map.set(key, files);
  }
  return map;
}

export function forAdapter(db: DatabaseSync, messageId: string, product: string) {
  if (!['codex', 'opencode'].includes(product)) return [];
  const result: { name: string; uri: string }[] = [];
  let imageBytes = 0;
  // Retain transport fallback for sessions that cannot open a local file.
  const files = db.prepare(`SELECT id,name,mime FROM message_files
    WHERE message_id=? AND (?='opencode' OR mime IN ('image/jpeg','image/png','image/webp'))
    ORDER BY rowid`);
  for (const { id, mime, name } of files.iterate(messageId, product)) {
    const content = fileBytes(db, String(id));
    if (!(content instanceof Uint8Array)) continue;
    if (product === 'codex') {
      if (imageBytes + content.byteLength > 8 * 1024 * 1024) continue;
      imageBytes += content.byteLength;
    }
    result.push({
      name: String(name),
      uri:
        'data:' +
        mime +
        ';base64,' +
        Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString('base64'),
    });
  }
  return result;
}

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { sensitiveName } from './outputs.ts';
import { verifiedBytes } from './file-store.ts';
import { MAX_BYTES, MAX_FILES, detect, type DecodedFile } from './attachments.ts';
import { validAttachmentName } from '@agent-chat/shared/files';
import type { BindingRecord } from '@agent-chat/shared';

// Only the cleanup screen needs to recognise legacy folders.
export function dropRoot(binding: Pick<BindingRecord, 'product' | 'projectPath'>) {
  return binding.product === 'opencode' || !binding.projectPath ? os.homedir() : binding.projectPath;
}

export function isDropFolder(root: string, id: string, folder: string) {
  if (!/^del_[a-f0-9]{12}$/.test(id)) return false;
  const leaf = 'AgentChat-' + id;
  return (
    (folder === path.join(root, leaf) || folder === path.join(root, '.agent-chat-drops', leaf)) &&
    fs.realpathSync.native(folder) === folder &&
    !fs.lstatSync(folder).isSymbolicLink()
  );
}

export function nativeHint(allowExports = true, mcp = false) {
  const edit = '按要求在当前项目中正常新建或修改文件，修订已有文档时沿用原文件，除非用户要求另存。';
  if (!allowExports) return edit + '\n';
  return edit + '回传附件时直接引用原文件，无需复制。' + (mcp
    ? '在 room_reply 的 filePaths 数组中列出要分享的文件路径。'
    : '在最终回复末尾每个文件单独一行写 <ac-path>项目相对路径或绝对路径</ac-path>。') + '\n';
}

// Prefer the exact roots recorded at session creation, including secondary roots.
// Existing conversations may only have a working directory.
function rootsFor(db: DatabaseSync, binding: BindingRecord) {
  const row = db.prepare(
    'SELECT roots FROM codex_session_projects WHERE binding_id=? UNION ALL SELECT roots FROM antigravity_session_projects WHERE binding_id=?',
  ).get(binding.id, binding.id);
  const roots: string[] = row ? JSON.parse(String(row.roots)) : [binding.projectPath];
  const id = binding.nativeSessionId;
  if (binding.product === 'antigravity' && /^[a-z0-9_-]+$/i.test(id))
    roots.push(path.join(os.homedir(), '.gemini', 'antigravity', 'brain', id));
  if (binding.product === 'codex' && /^[a-f0-9-]{36}$/i.test(id))
    roots.push(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'generated_images', id));
  return roots.filter(root => root && path.isAbsolute(root) && !/^[/\\]{2}/.test(root));
}

function projectFile(roots: string[], input: string) {
  if (!roots.length || !input || /^[/\\]{2}/.test(input) || /[\x00-\x1f]/.test(input)) return;
  const file = path.resolve(roots[0], input);
  if (file.slice(path.parse(file).root.length).includes(':')) return;
  const name = path.basename(file);
  if (!validAttachmentName(name) || sensitiveName(name)) return;
  for (const root of roots) {
    const rel = path.relative(root, file);
    if (!rel || path.isAbsolute(rel) || rel.split(path.sep).some(part =>
      /^(?:\.\.|\.git|\.ssh|\.aws|\.gnupg)$/i.test(part))) continue;
    const actual = fs.realpathSync.native(file);
    if (path.relative(file, actual) || !fs.lstatSync(file).isFile()) return;
    return actual;
  }
}

// Only explicit handoffs count. A path mentioned in a review or a tool's
// intermediate write is not an invitation to send that file to the room.
export function projectReply(db: DatabaseSync, binding: BindingRecord | undefined, text: string,
                             base: DecodedFile[], paths: string[] = []) {
  if (!paths.length && !text.trimEnd().endsWith('</ac-path>')) return { text, files: base };
  const requested = [...paths];
  const lines = text.trimEnd().split(/\r?\n/);
  const tags: string[] = [];
  while (lines.length) {
    const tag = /^<ac-path>([^<>\r\n]+)<\/ac-path>$/.exec(lines.at(-1)!.trim());
    if (!tag) break;
    tags.push(tag[1].trim());
    lines.pop();
    while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  }
  if (tags.length) {
    requested.push(...tags.reverse());
    text = lines.join('\n');
  }
  if (!requested.length) return { text, files: base };
  if (!binding) return { text: (text + '\n[本轮未开启项目附件回传]').trim(), files: base };
  const roots = rootsFor(db, binding);
  const files: DecodedFile[] = [];
  let size = 0, skipped = false;
  // A malformed reply cannot trigger an unbounded number of filesystem probes.
  const unique = [...new Set(requested)];
  if (unique.length > MAX_FILES) skipped = true;
  for (const input of unique.slice(0, MAX_FILES)) {
    try {
      const file = projectFile(roots, input);
      if (!file) throw Error();
      if (files.some(f => f.reference === file)) continue;
      const length = fs.lstatSync(file).size;
      if (!length || length > MAX_BYTES - size) throw Error();
      const bytes = verifiedBytes({path: file, size: length});
      if (!bytes) throw Error();
      files.push({ name: path.basename(file), bytes, mime: detect(bytes), origin: undefined,
        sha256: createHash('sha256').update(bytes).digest('hex'), reference: file });
      size += length;
    } catch {
      skipped = true;
    }
  }
  for (const upload of base) {
    if (files.some(f => f.sha256 === upload.sha256)) continue;
    if (files.length >= MAX_FILES || upload.bytes.length > MAX_BYTES - size) { skipped = true; continue; }
    files.push(upload);
    size += upload.bytes.length;
  }
  if (skipped) text += '\n[部分附件不可读、超限或不在当前项目与会话目录内]';
  return { text: text.trim() || '[附件]', files };
}

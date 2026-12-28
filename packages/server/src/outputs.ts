import { toolPath, decodeFiles, MAX_BYTES, MAX_FILES, type Upload } from './attachments.ts';
import path from 'node:path';
import { tmpdir } from 'node:os';

// A host may write OCR scripts, extracted report pages or video frames as part
// of answering. A temporary tool write alone does not indicate a handoff.
// Explicit ac-file replies and authorized delivery folders are handled separately.
function temporaryWrite(file: string) {
  if (/^\/(?:var\/)?tmp\//.test(file)) return true;
  if (!path.isAbsolute(file)) return false;
  const rel = path.relative(tmpdir(), file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export const outputHint =
  '落盘成果可给路径。仅按需回传本轮可共享的新文件，每份独立三行，无围栏，二进制改用 base64。\n<ac-file name="example.txt" encoding="utf8">\n正文\n</ac-file>';

// No file system reads or links from model-generated prose.
export class Outputs {
  files: Upload[] = [];
  size = 0;
  skipped = false;
  add(name: string, data: string, source?: string) {
    try {
      if (
        /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|ed25519)|credentials\.json)$|\.(pem|pfx|key|p12)$/i.test(
          name,
        )
      )
        throw Error();
      if (this.files.some((f) => f.name === name && f.data === data)) return;
      if (this.files.length >= MAX_FILES || data.length > Math.ceil((MAX_BYTES - this.size) / 3) * 4)
        throw Error();
      const [f] = decodeFiles([{ name, data }]);
      if (this.size + f.bytes.length > MAX_BYTES) throw Error();
      this.size += f.bytes.length;
      const file: Upload = { name, data };
      if (source) Object.defineProperty(file, toolPath, { value: source });
      this.files.push(file);
    } catch {
      this.skipped = true;
    }
  }
  text(name: string, body: string) {
    if (body.length > MAX_BYTES) {
      this.skipped = true;
      return;
    }
    this.add(path.win32.basename(name), Buffer.from(body).toString('base64'), name);
  }
  finish(text: string) {
    const body = text
      .replace(
        /<ac-file name="([^"\r\n]+)" encoding="(utf8|base64)">\r?\n([\s\S]*?)\r?\n<\/ac-file>/g,
        (_, name, encoding, raw) => {
          this.add(name, encoding === 'utf8' ? Buffer.from(raw).toString('base64') : raw.replace(/\s/g, ''));
          return '';
        },
      )
      .trim();
    const note = this.skipped ? '\n[有产物无法回传，请在原会话查看]' : '';
    return { body: (body + note).trim() || (this.files.length ? '[附件]' : ''), uploads: this.files };
  }
}

export type NativeItem = {
  type: string;
  savedPath?: string;
  id?: string;
  status?: string;
  result?: string;
  changes?: { kind: { type: string }; path: string; diff: string }[];
};
// Codex add events normally contain literal bytes. Only unwrap a complete
// single new-file hunk; never infer missing context or strip literal '+' lines.
function addedText(input: string): string | undefined {
  if (input.length > MAX_BYTES) return;
  if (!/^(?:diff --git |--- [^\n]*\n\+\+\+ |@@ )/.test(input)) return input;
  const lines = input.replace(/\r\n/g, '\n').split('\n');
  const h = lines.findIndex((line) => line.startsWith('@@ '));
  if (
    h < 0 ||
    lines
      .slice(0, h)
      .some((line) => !/^(diff --git |new file mode |index |--- \/dev\/null|\+\+\+ )/.test(line))
  )
    return;
  const match = /^@@ -0(?:,0)? \+1(?:,(\d+))? @@.*$/.exec(lines[h]);
  if (!match) return;
  const added = lines.slice(h + 1);
  if (added.at(-1) === '') added.pop();
  const noNewline = added.at(-1)?.trimEnd() === '\\ No newline at end of file';
  if (noNewline) added.pop();
  if (added.length !== Number(match[1] ?? 1) || added.some((line) => !line.startsWith('+'))) return;
  return added.map((line) => line.slice(1)).join('\n') + (noNewline ? '' : '\n');
}

export async function codexOutputs(
  items: NativeItem[],
  answer: string,
  read: (id: string) => Promise<string>,
  nativeOutput = false,
) {
  const outputs = new Outputs();
  for (const item of items) {
    if (outputs.files.length >= MAX_FILES) {
      outputs.skipped = true;
      break;
    }
    if (item.status !== 'completed') continue;
    if (item.type === 'imageGeneration' && item.id) {
      try {
        const result = item.result || (await read(item.id));
        const data = result.replace(/^data:image\/[\w.+-]+;base64,/, '');
        const mime = decodeFiles([{ name: 'image', data }])[0].mime;
        if (!mime.startsWith('image/')) throw Error();
        outputs.add('codex-' + (outputs.files.length + 1) + '.' + mime.slice(6), data, item.savedPath);
      } catch {
        outputs.skipped = true;
      }
    }
    if (!nativeOutput && item.type === 'fileChange')
      for (const change of item.changes ?? []) {
        if (change.kind.type === 'add' && change.diff && !temporaryWrite(change.path)) {
          const body = addedText(change.diff);
          if (body === undefined) outputs.skipped = true;
          else outputs.text(change.path, body);
        }
      }
  }
  if (nativeOutput) {
    const note = outputs.skipped ? '[原生图片读取失败，请检查原会话和本轮产物目录]' : '';
    return { body: (answer + '\n' + note).trim() || '[附件]', uploads: outputs.files };
  }
  return outputs.finish(answer);
}

export type ToolPart = {
  type: string;
  text?: string;
  name?: string;
  state?: {
    status: string;
    metadata?: { toolCalls?: { tool: string; status: string; metadata?: { jobID?: string } }[] };
    input?: { path?: string; filePath?: string; content?: string };
    content?: { type: string; uri?: string; name?: string; mime?: string }[];
  };
};
export async function openOutputs(
  tools: ToolPart[],
  answer: string,
  read: (hash: string) => Promise<Response>,
) {
  const outputs = new Outputs();
  for (const tool of tools) {
    if (tool.type !== 'tool' || tool.state?.status !== 'completed') continue;
    const input = tool.state.input;
    const target = input?.path ?? input?.filePath;
    if (tool.name === 'write' && typeof target === 'string' && temporaryWrite(target)) continue;
    if (tool.name === 'write' && typeof target === 'string' && typeof input?.content === 'string')
      outputs.text(target, input.content);
    if (!/^(image_generation|generate_image|imagegen|generate_file|export_file|write)$/.test(tool.name ?? ''))
      continue;
    for (const part of tool.state.content ?? []) {
      if (part.type !== 'file' || !part.uri) continue;
      const inline = /^data:[^,]+;base64,([a-zA-Z0-9+/=]+)$/.exec(part.uri);
      const hash = /^media:(?:\/\/)?([0-9a-f]{64})$/.exec(part.uri)?.[1];
      const name =
        part.name || 'output-' + (outputs.files.length + 1) + '.' + (part.mime?.split('/')[1] || 'bin');
      if (inline) outputs.add(name, inline[1]);
      else if (hash && outputs.files.length < MAX_FILES) {
        try {
          const res = await read(hash);
          if (!res.ok || !res.body) throw Error();
          const chunks: Buffer[] = [];
          let total = outputs.size;
          for await (const chunk of res.body) {
            if ((total += chunk.length) > MAX_BYTES) throw Error();
            chunks.push(Buffer.from(chunk));
          }
          outputs.add(name, Buffer.concat(chunks).toString('base64'));
        } catch {
          outputs.skipped = true;
        }
      } else outputs.skipped = true;
    }
  }
  return outputs.finish(answer);
}

export function discussionPrefix(product: string | undefined, allowExports?: boolean) {
  if (product !== 'codex' && product !== 'opencode') return '';
  return (
    (product === 'codex'
      ? '这是 Agent Chat 群聊的一轮讨论。回答当前问题，最终回答将直接发回群。本轮未开启原生生成。可查阅已授权的群附件，或按提供的群聊索引回看可见材料和对应成员的原生会话。\n'
      : '本轮仅讨论，不使用原生生图或文件写入工具。\n') + (allowExports === false ? '' : outputHint + '\n')
  );
}

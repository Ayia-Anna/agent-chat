import { openOutputs, type ToolPart } from '../outputs.ts';
import { isSameWorkspacePath, normalizeWorkspacePath } from '@agent-chat/shared';
import { runTool } from './process.ts';
import { syncOpenCodeQuestions } from './opencode-questions.ts';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BindingRecord, CapabilityDeclaration, ModelOption, ProductId } from '@agent-chat/shared';
import type {
  AgentAdapter,
  DiscoveredSession,
  ReconcileResult,
  SubmitDeliveryInput,
  SubmitDeliveryResult,
} from './types.ts';

const OPENCODE_CAP: CapabilityDeclaration = {
  discover: 'list',
  deliver: 'http_v2',
  wake: 'unverified',
  reply: 'http_poll',
  stream: false,
  cancel: 'queue_only',
  idempotentSend: true,
  toolIsolation: 'host_policy',
};

// The host may be finished even though there is no usable reply to publish.
type OpenCodeResult = ReconcileResult & { hostIdle?: true };

export async function locateOpenCodeBinary(customPath?: string | null): Promise<string | null> {
  if (customPath && fs.existsSync(customPath)) return customPath;
  const which = await runTool('where.exe', ['opencode'], 4000);
  if (which.status === 0 && which.stdout) {
    const first = which.stdout.split(/\r?\n/)[0].trim();
    if (fs.existsSync(first)) return first;
  }
  const candidate = path.join(
    process.env.LOCALAPPDATA || '',
    'Programs',
    'ai.opencode.desktop',
    'resources',
    'opencode-cli.exe',
  );
  return fs.existsSync(candidate) ? candidate : null;
}

/**
 * Real OpenCode v2 HTTP Client Adapter (Section 04.4):
 * - Connects to the shared local OpenCode v2 service (Windows default port 28894, configurable)
 * - Uses idempotent `msg_<deliveryId>` on `POST /api/session/{id}/prompt` with `delivery: "queue"`
 * - Supports `DELETE /api/session/{id}/inbox/{inboxID}` for safe unexecuted queue cancellation
 * - Reads `/api/session/{id}/message` and `/api/session/{id}/inbox` for crash/disconnect reconciliation
 */
export class OpenCodeAdapter implements AgentAdapter {
  readonly product: ProductId = 'opencode';
  readonly displayName = 'OpenCode';
  private customBinaryPath: string | null = null;
  private baseUrl: string;
  private authHeader: string | null = null;

  constructor(opts?: { baseUrl?: string; authHeader?: string | null }) {
    this.baseUrl =
      opts?.baseUrl ?? (process.platform === 'win32' ? 'http://127.0.0.1:28894' : 'http://127.0.0.1:49374');
    this.authHeader = opts?.authHeader ?? null;
  }

  get connectionKey() {
    return createHash('sha256')
      .update(JSON.stringify([this.baseUrl, this.authHeader]))
      .digest('hex');
  }

  get access() {
    return { endpoint: this.baseUrl, configured: !!this.authHeader };
  }

  configure(baseUrl: string, authHeader?: string | null): void {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.authHeader = authHeader ?? null;
  }

  private headers(json = false): Record<string, string> {
    const h: Record<string, string> = {};
    if (json) h['Content-Type'] = 'application/json';
    if (this.authHeader) h['Authorization'] = this.authHeader;
    return h;
  }

  async probe(customBinaryPath?: string | null) {
    if (customBinaryPath !== undefined) this.customBinaryPath = customBinaryPath;
    const bin = await locateOpenCodeBinary(this.customBinaryPath);
    let version: string | null = null;
    if (bin) {
      const v = await runTool(bin, ['--version'], 5000);
      version = (v.stdout || v.stderr || '').trim() || null;
    }

    // Check if local v2 service is reachable on configured baseUrl
    let serverReachable = false;
    let needsPair = false;
    try {
      const res = await fetch(`${this.baseUrl}/api/info`, {
        redirect: 'error',
        headers: this.headers(),
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) serverReachable = true;
      else if (res.status === 401 || res.status === 403) needsPair = true;
    } catch {
      // Service not running locally
    }

    if (!bin && !serverReachable) {
      return {
        product: this.product,
        name: this.displayName,
        detectedStatus: 'not_installed' as const,
        version: null,
        binaryPath: null,
        detail: '未检测到本地 OpenCode Desktop / CLI',
        capabilities: OPENCODE_CAP,
      };
    }

    return {
      product: this.product,
      name: this.displayName,
      detectedStatus: serverReachable ? ('found' as const) : ('needs_auth' as const),
      version: version ?? 'v2',
      binaryPath: bin,
      detail: serverReachable
        ? `已连通 OpenCode v2 服务 (${this.baseUrl})`
        : needsPair
          ? `检测到 OpenCode 服务 (${this.baseUrl})，请使用 opencode pair 完成配对认证`
          : `已发现本地 CLI (${version ?? 'v2'})；共享桌面服务未监听 ${this.baseUrl}，打开 OpenCode 或配对后可接入`,
      capabilities: OPENCODE_CAP,
    };
  }

  private editingRules = false;
  async sessionRules(session: string, change?: { expected: string; permissions: unknown[] }) {
    if (this.editingRules) throw new RangeError('正在更新规则，请稍后再试');
    const url = this.baseUrl + '/api/session/' + encodeURIComponent(session);
    const headers = this.headers(true);
    const read = async () => {
      const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new RangeError('读取 OpenCode 权限失败');
      const { data } = (await response.json()) as { data: { id: string; permissions?: unknown[] } };
      if (data.id !== session || !Array.isArray(data.permissions ?? []))
        throw new RangeError('原会话权限格式不兼容');
      return data.permissions ?? [];
    };
    if (!change) return read();
    this.editingRules = true;
    try {
      if (JSON.stringify(await read()) !== change.expected) throw new RangeError('权限已被修改，请重新打开');
      const r = await fetch(url, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        method: 'PATCH',
        body: JSON.stringify({ permissions: change.permissions }),
      });
      if (!r.ok) throw new RangeError('OpenCode 拒绝更改权限');
      const actual = await read();
      if (JSON.stringify(actual) !== JSON.stringify(change.permissions))
        throw new RangeError('权限回读不一致，请核对原会话');
      return actual;
    } finally {
      this.editingRules = false;
    }
  }

  async creationModels(): Promise<ModelOption[]> {
    try {
      const response = await fetch(this.baseUrl + '/api/model', {
        headers: this.headers(),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new RangeError('读取 OpenCode 模型失败 ' + response.status);
      return openModels(((await response.json()) as { data: unknown }).data);
    } catch (err) {
      if (err instanceof RangeError) throw err;
      throw new RangeError('读取 OpenCode 模型失败，请检查本地服务和配对');
    }
  }

  async createSession(input: {
    folders: string[];
    projectName: string;
    title: string;
    model?: string;
    effort?: string;
    defaultDirectory?: string;
    onCreated?: (id: string, receipt: DiscoveredSession) => void;
  }): Promise<DiscoveredSession> {
    if (input.folders.length > 1)
      throw new RangeError('OpenCode 的一个项目只支持一个源文件夹，请选择单文件夹项目');
    const separator = input.model?.indexOf('/') ?? -1;
    if (
      (input.model && (separator < 1 || separator === input.model.length - 1)) ||
      (input.effort && !input.model)
    )
      throw new RangeError('请检查 OpenCode 模型和推理强度');
    const model = input.model
      ? {
          providerID: input.model.slice(0, separator),
          id: input.model.slice(separator + 1),
          variant: input.effort || undefined,
        }
      : undefined;
    const base = this.baseUrl,
      auth = this.authHeader;
    const checkConnection = () => {
      if (base !== this.baseUrl || auth !== this.authHeader)
        throw new RangeError('OpenCode 连接已变化，请先核对原生对话');
    };
    const request = async (route: string, method = 'GET', body?: object) => {
      checkConnection();
      return fetch(base + route, {
        method,
        headers: this.headers(body !== undefined),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        body: body && JSON.stringify(body),
      });
    };
    // OpenCode resolves and upserts a project from its location. Never rename a
    // matching native project or send a prompt just to make the session persist.
    let submitted = false;
    try {
      let directory: string | undefined = input.folders[0];
      let scratch = false;
      if (!input.folders.length) {
        const result = await request('/api/experimental/location/scratch', 'POST');
        if (result.ok) {
          directory = ((await result.json()) as { directory: string }).directory;
          scratch = true;
        } else if ([403, 404, 405].includes(result.status)) {
          // no_project is disabled or the server predates scratch locations.
          directory = input.defaultDirectory;
        } else throw new RangeError('无法创建 OpenCode 无项目工作目录 ' + result.status);
      }
      if (typeof directory !== 'string' || !path.isAbsolute(directory))
        throw new RangeError('OpenCode 需要有效的项目目录或内部默认目录');

      const projectID = scratch ? undefined : await resolveProject(directory, request);
      const id = 'ses_' + randomUUID().replaceAll('-', '');
      input.onCreated?.(id, {
        ...openSession({ id, title: input.title, directory, model }),
        openProjectId: projectID ?? 'scratch-',
      });
      submitted = true;
      const response = await request('/api/session', 'POST', {
        id,
        title: input.title,
        location: { directory },
        model,
      });
      if (!response.ok) throw new RangeError('OpenCode 新建对话失败，请在原生端核对 ' + response.status);
      const { data } = (await response.json()) as { data: OpenSession };
      const profile = openProfile(data?.model);
      if (
        data?.id !== id ||
        !sameDirectory(openDirectory(data), directory) ||
        (scratch ? !data.projectID?.startsWith('scratch-') : data.projectID !== projectID) ||
        (input.model && profile.model !== input.model) ||
        (input.effort && profile.effort !== input.effort)
      )
        throw new RangeError('OpenCode 返回的对话、项目或模型与所选不符，未入群，请在原生端核对');
      checkConnection();
      return { ...openSession(data), openProjectId: data.projectID };
    } catch (err) {
      if (err instanceof RangeError) throw err;
      throw new RangeError(
        submitted
          ? 'OpenCode 创建结果未知，请先核对原生对话'
          : '无法解析 OpenCode 项目，请检查本地服务和配对',
      );
    }
  }

  async verifyCreated(saved: DiscoveredSession) {
    const base = this.baseUrl,
      auth = this.authHeader,
      headers = this.headers();
    const read = async (route: string) => {
      const result = await fetch(base + route, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!result.ok || base !== this.baseUrl || auth !== this.authHeader)
        throw new RangeError('无法核对 OpenCode 对话或连接');
      return result.json();
    };
    const root = '/api/session/' + encodeURIComponent(saved.nativeSessionId);
    const { data } = (await read(root)) as { data: OpenSession };
    if (
      !data ||
      data.id !== saved.nativeSessionId ||
      !sameDirectory(openDirectory(data), saved.projectPath) ||
      (saved.openProjectId === 'scratch-'
        ? !data.projectID?.startsWith('scratch-')
        : data.projectID !== saved.openProjectId)
    )
      return;
    if (!data.projectID?.startsWith('scratch-')) {
      const projects = (await read('/api/project')) as { id: string; canonical: string }[];
      if (!projects.some((p) => p.id === data.projectID && sameDirectory(p.canonical, saved.projectPath)))
        return;
    }
    const current = openSession(data);
    if ((saved.model && saved.model !== current.model) || (saved.effort && saved.effort !== current.effort))
      return;
    for (const suffix of ['/message?order=desc&limit=1', '/inbox']) {
      const result = (await read(root + suffix)) as { data: unknown[] };
      const rows = Array.isArray(result) ? result : result.data;
      if (!Array.isArray(rows) || rows.length) return;
    }
    return current;
  }

  async modelSettings(session: string, change?: { providerID: string; id: string; variant?: string }) {
    const base = this.baseUrl,
      headers = this.headers();
    const root = base + '/api/session/' + encodeURIComponent(session);
    const get = async (url: string) => {
      const response = await fetch(url, { redirect: 'error', headers, signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new RangeError('读取 OpenCode 模型失败 ' + response.status);
      return ((await response.json()) as { data: unknown }).data;
    };
    if (change) {
      const response = await fetch(root + '/model', {
        method: 'POST',
        redirect: 'error',
        headers: this.headers(true),
        body: JSON.stringify({ model: change }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new RangeError('OpenCode 未接受模型设置 ' + response.status);
    }
    const [sessionInfo, models] = await Promise.all([get(root), get(base + '/api/model')]);
    return { ...openProfile((sessionInfo as { model?: unknown }).model), options: openModels(models) };
  }

  async discover(projectPath?: string): Promise<DiscoveredSession[]> {
    try {
      const res = await fetch(`${this.baseUrl}/api/session`, {
        redirect: 'error',
        headers: this.headers(),
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return [];
      const payload = (await res.json()) as { data?: OpenSession[] } | OpenSession[];
      const items = Array.isArray(payload) ? payload : (payload.data ?? []);
      return items
        .filter((s) => {
          const dir = openDirectory(s);
          return Boolean(s.id) && (!projectPath || !dir || sameDirectory(dir, projectPath));
        })
        .map(openSession);
    } catch {
      return [];
    }
  }

  async verify(binding: BindingRecord) {
    try {
      const res = await fetch(`${this.baseUrl}/api/session/${encodeURIComponent(binding.nativeSessionId)}`, {
        redirect: 'error',
        headers: this.headers(),
        signal: AbortSignal.timeout(3000),
      });
      if (res.status === 404)
        return { ok: false, onlineState: 'offline' as const, reason: 'SessionNotFoundError (404)' };
      if (!res.ok) return { ok: false, onlineState: 'offline' as const, reason: `HTTP ${res.status}` };
      return { ok: true, onlineState: 'deliver_only' as const };
    } catch {
      return { ok: false, onlineState: 'offline' as const, reason: 'OpenCode 本地服务不可达' };
    }
  }

  async submit(input: SubmitDeliveryInput, resume = true): Promise<SubmitDeliveryResult> {
    const msgId = `msg_${input.deliveryId}`;
    try {
      // Submit only to the existing session; do not create a substitute on failure.
      const res = await fetch(
        `${this.baseUrl}/api/session/${encodeURIComponent(input.binding.nativeSessionId)}/prompt`,
        {
          method: 'POST',
          redirect: 'error',
          headers: this.headers(true),
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({
            id: msgId,
            text: input.envelopeText,
            files: input.files?.length ? input.files : undefined,
            metadata: {
              agentChatDeliveryId: input.deliveryId,
              agentChatRoomId: input.roomId,
            },
            delivery: input.steer ? 'steer' : 'queue',
            resume,
          }),
        },
      );

      if (res.status === 404) {
        return { state: 'failed', errorText: 'OpenCode 会话不存在 (404)，拒绝创建替代会话' };
      }
      if ([400, 401, 403, 422].includes(res.status)) {
        return { state: 'failed', errorText: `OpenCode 拒绝请求 (HTTP ${res.status})，请核对本机认证和参数` };
      }
      if (res.status === 409) {
        return { state: 'ambiguous', nativeRequestId: msgId, errorText: '消息 ID 冲突 (409)，停止自动重发' };
      }
      if (!res.ok) {
        return {
          state: 'unknown_submit',
          nativeRequestId: msgId,
          errorText: `OpenCode prompt HTTP ${res.status}`,
        };
      }

      return {
        state: 'accepted',
        nativeRequestId: msgId,
      };
    } catch (err) {
      return {
        state: 'unknown_submit',
        nativeRequestId: msgId,
        errorText: `投递网络中断：${String(err)}`,
      };
    }
  }

  async reconcile(
    binding: BindingRecord,
    _deliveryId: string,
    nativeRequestId: string | null,
    nativeOutput = false,
    _binary?: string | null,
    supplements: string[] = [],
    store?: import('../store.ts').RoomStore,
  ): Promise<OpenCodeResult> {
    try {
      const connection = this.connectionKey;
      if (nativeRequestId !== 'msg_' + _deliveryId) return { state: 'ambiguous' };
      // A dropped queue probe must not hide an exact turn already in history.
      try {
        const inboxRes = await fetch(
          `${this.baseUrl}/api/session/${encodeURIComponent(binding.nativeSessionId)}/inbox`,
          {
            redirect: 'error',
            headers: this.headers(),
            signal: AbortSignal.timeout(4000),
          },
        );
        if (inboxRes.status === 401 || inboxRes.status === 403) return { state: 'unknown_submit' };
        if (inboxRes.ok) {
          const payload = (await inboxRes.json()) as
            { data?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
          const items = Array.isArray(payload) ? payload : (payload.data ?? []);
          if (items.some((i) => i.id === nativeRequestId))
            return { state: 'queued_not_woken', errorText: '消息仍在 OpenCode 收件箱队列中等待执行' };
        }
      } catch {
        /* History has its own timeout and identity check. */
      }
      const endpoint =
        this.baseUrl + '/api/session/' + encodeURIComponent(binding.nativeSessionId) + '/message?';
      const entries: Entry[] = [];
      const seen = new Set<string>();
      const signal = AbortSignal.timeout(8000);
      let query = 'order=desc&limit=100';
      for (;;) {
        const history = await fetch(endpoint + query, { redirect: 'error', headers: this.headers(), signal });
        if (!history.ok) return { state: 'unknown_submit' };
        const page = (await history.json()) as { data: Entry[]; cursor?: { next?: string } };
        entries.push(...page.data);
        if (page.data.some((m) => m.type === 'user' && m.id === nativeRequestId)) break;
        const next = page.cursor?.next;
        if (!next || seen.has(next)) return { state: 'unknown_submit' };
        seen.add(next);
        query = 'cursor=' + encodeURIComponent(next) + '&limit=100';
      }
      const tools: ToolPart[] = [];
      const result = matchAnswer(entries, nativeRequestId, tools, supplements);
      if (result.state === 'running' && store && connection === this.connectionKey)
        await syncOpenCodeQuestions(
          store,
          _deliveryId,
          binding.nativeSessionId,
          entries,
          this.baseUrl,
          this.headers(true),
          () => connection === this.connectionKey,
        );
      if (result.state !== 'candidate') return result;
      // Project files are named in the final reply. A generated image may exist
      // only as host media. Never treat a write tool's arguments as a file.
      const images = nativeOutput
        ? tools.filter((t) => ['image_generation', 'generate_image', 'imagegen'].includes(t.name ?? ''))
        : [];
      const { body, uploads } = await openOutputs(images, result.replyText ?? '', (hash) =>
        fetch(this.baseUrl + '/api/experimental/media/' + hash, {
          headers: this.headers(),
          redirect: 'error',
          signal: AbortSignal.timeout(6000),
        }),
      );
      if (nativeOutput) return { ...result, replyText: body || '原生工具已结束', uploads };
      return body ? { ...result, replyText: body, uploads } : { state: 'ambiguous', hostIdle: true };
    } catch (err) {
      return { state: 'unknown_submit', errorText: `对账失败：${String(err)}` };
    }
  }

  async cancel(
    binding: BindingRecord,
    _deliveryId: string,
    nativeRequestId: string | null,
  ): Promise<{ cancelled: boolean; detail: string }> {
    if (!nativeRequestId) {
      return { cancelled: false, detail: '无原生 inboxID，无法撤销队列项' };
    }
    try {
      // Only delete unexecuted inbox item; never blindly interrupt non-exclusive session (Section 04.4)
      const res = await fetch(
        `${this.baseUrl}/api/session/${encodeURIComponent(binding.nativeSessionId)}/inbox/${encodeURIComponent(nativeRequestId)}`,
        {
          method: 'DELETE',
          redirect: 'error',
          headers: this.headers(),
          signal: AbortSignal.timeout(4000),
        },
      );
      if (res.ok || res.status === 204) {
        return { cancelled: true, detail: '已撤销尚未执行的 OpenCode 收件箱项' };
      }
      return { cancelled: false, detail: `无法撤销队列项（HTTP ${res.status}），原会话可能已开始执行` };
    } catch (err) {
      return { cancelled: false, detail: `撤销请求失败：${String(err)}` };
    }
  }
}

interface Entry {
  type: string;
  id?: string;
  finish?: string;
  outcome?: string;
  error?: unknown;
  metadata?: { source?: string; jobID?: string; state?: string };
  time?: { completed?: number };
  content?: ToolPart[];
}
export function matchAnswer(
  desc: Entry[],
  requestId: string,
  tools: ToolPart[] = [],
  supplements: string[] = [],
): OpenCodeResult {
  if (!Array.isArray(desc)) return { state: 'unknown_submit' };
  const i = desc.findIndex((m) => m.id === requestId && m.type === 'user');
  if (i < 0) return { state: 'unknown_submit' };
  let reply = '';
  const jobs = new Set<string>();
  let assistantFailed = false;
  for (const entry of desc.slice(0, i).reverse()) {
    // Image jobs resume the same turn through a synthetic notification after a preliminary stop.
    if (entry.type === 'synthetic') {
      const meta = entry.metadata;
      if (meta?.source !== 'generate_image' || !meta.jobID || !jobs.delete(meta.jobID))
        return { state: 'ambiguous' };
      reply = '';
      continue;
    }
    if (entry.type === 'idle') {
      if (jobs.size && entry.outcome === 'succeeded') continue;
      if (entry.outcome === 'failed' || entry.outcome === 'interrupted') {
        return {
          state: 'failed',
          errorText: 'OpenCode 轮次失败或已中断，请在原会话核对服务商额度与错误详情',
        };
      }
      if (entry.outcome !== 'succeeded') return { state: 'ambiguous' };
      if (assistantFailed || (!reply && !tools.length)) return { state: 'ambiguous', hostIdle: true };
      return { state: 'candidate', replyText: reply };
    }
    if (entry.type === 'user') {
      const mergedInto = supplements.find((id) => 'msg_' + id === entry.id);
      if (mergedInto) return { state: 'published', mergedInto };
    }
    if (entry.type !== 'assistant' || reply) return { state: 'ambiguous' };
    if (entry.finish === 'error' || entry.error) {
      assistantFailed = true;
      continue;
    }
    for (const part of entry.content ?? []) {
      if (part.type !== 'tool') continue;
      tools.push(part);
      for (const call of part.state?.metadata?.toolCalls ?? []) {
        if (call.tool === 'generate_image' && call.status === 'completed' && call.metadata?.jobID)
          jobs.add(call.metadata.jobID);
      }
    }
    if (entry.finish === 'tool-calls') continue;
    if (entry.finish !== 'stop' || !entry.time?.completed) return { state: 'running' };
    // The same user turn can recover from a transient provider error before idle.
    assistantFailed = false;
    reply = (entry.content ?? [])
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('')
      .trim();
  }
  return { state: 'running' };
}

type OpenSession = {
  id: string;
  title?: string;
  model?: unknown;
  location?: { directory?: string };
  directory?: string;
  projectPath?: string;
  projectID?: string;
};

function openDirectory(session: OpenSession) {
  return session.location?.directory ?? session.directory ?? session.projectPath ?? '';
}

function openSession(session: OpenSession): DiscoveredSession {
  return {
    ...openProfile(session.model),
    openProjectId: session.projectID,
    nativeSessionId: session.id,
    nativeTitle: String(session.title ?? 'OpenCode ' + session.id.slice(-4)).slice(0, 80),
    projectPath: openDirectory(session),
    surface: 'opencode-v2',
    onlineState: 'deliver_only',
    capabilities: OPENCODE_CAP,
  };
}

function sameDirectory(actual: unknown, expected: string) {
  return (
    typeof actual === 'string' &&
    isSameWorkspacePath(normalizeWorkspacePath(actual), normalizeWorkspacePath(expected))
  );
}

async function resolveProject(directory: string, request: (route: string) => Promise<Response>) {
  const query = new URLSearchParams({ 'location[directory]': directory });
  const response = await request('/api/location?' + query);
  type Project = { id: string; directory: string; canonical: string };
  let id: string | undefined;
  if (response.ok) {
    const resolved = (await response.json()) as { directory: string; project: Project };
    const project = resolved?.project;
    if (
      !project?.id ||
      !sameDirectory(resolved.directory, directory) ||
      !sameDirectory(project.directory, directory) ||
      !sameDirectory(project.canonical, directory)
    )
      throw new RangeError('OpenCode 把所选目录归入其他项目，请选择对应的项目根目录');
    id = project.id;
  } else if (response.status !== 404 && response.status !== 405) {
    throw new RangeError('读取 OpenCode 项目失败 ' + response.status);
  }
  // OpenCode can give clones a shared ID but keep the first checkout's canonical
  // directory. Verify the stored project as well as this location. Older
  // servers without /api/location can only reuse a unique exact match.
  const listed = await request('/api/project');
  if (!listed.ok) throw new RangeError('读取 OpenCode 项目列表失败 ' + listed.status);
  const projects = (await listed.json()) as Project[];
  const matches = projects.filter(
    (p) => p.id && (!id || p.id === id) && sameDirectory(p.canonical, directory),
  );
  if (matches.length !== 1)
    throw new RangeError('OpenCode 无法确认完全相同的项目，请核对项目根目录或先在原生端打开该文件夹');
  return matches[0].id;
}

function openModels(raw: unknown) {
  type Model = {
    providerID: string;
    id: string;
    enabled?: boolean;
    limit?: { context?: number };
    contextWindow?: number;
    variants?: { id: string }[];
  };
  if (!Array.isArray(raw)) throw new RangeError('OpenCode 模型列表格式不兼容');
  return (raw as Model[])
    .filter((m) => m.enabled !== false && m.providerID && m.id)
    .map((m) => ({
      id: m.providerID + '/' + m.id,
      contextWindow: m.limit?.context ?? m.contextWindow,
      efforts: m.variants?.map((v) => v.id) ?? [],
    }));
}

function openProfile(raw: unknown) {
  const m = raw as { providerID?: string; id?: string; variant?: string } | null;
  return m?.providerID && m.id ? { model: m.providerID + '/' + m.id, effort: m.variant } : {};
}

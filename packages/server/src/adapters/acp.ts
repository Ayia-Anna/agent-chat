import { setTimeout as sleep } from 'node:timers/promises';
import { access, constants, stat } from 'node:fs/promises';
import path from 'node:path';
import { prepareAcpSession, type PrepareAcpInput } from './acp-session.ts';
import { AcpQuestions, prepareDshQuestions } from './acp-questions.ts';
import { BinaryCache } from './binary-cache.ts';
import { runTool, openDiscovery } from './process.ts';
import {
  normalizeWorkspacePath,
  type BindingRecord,
  type CapabilityDeclaration,
  type ProductId,
} from '@agent-chat/shared';
import type {
  AgentAdapter,
  DiscoveredSession,
  ReconcileResult,
  SubmitDeliveryInput,
  SubmitDeliveryResult,
} from './types.ts';

const ACP_CAP: CapabilityDeclaration = {
  discover: 'list',
  deliver: 'acp',
  wake: 'unverified',
  reply: 'acp_stream',
  stream: true,
  cancel: 'protocol',
  idempotentSend: false,
  toolIsolation: 'host_policy',
};

// Only classify explicit host rejections before any output or tool activity.
// Never forward an upstream error body, which might contain credentials.
function promptRefusal(error: unknown) {
  const { code, message, data } = error as { code?: number; message?: string; data?: { details?: string } };
  if (code === -32000) {
    if (typeof message === 'string' && /subscription.*access to Kimi Code/i.test(message))
      return '当前订阅没有 Kimi Code 推理权限，请核对账号或改用已配置的模型，未自动重试';
    return 'ACP 要求授权，请在 Agent 中核对登录和模型访问权限，未自动重试';
  }
  if ([message, data?.details].some((s) => typeof s === 'string' && /^Model not set[.]?$/i.test(s)))
    return 'Agent 尚未设置模型，请先配置可用模型，未自动重试';
}

export interface AcpAdapterOptions {
  product: ProductId;
  displayName: string;
  command: string;
  args: string[];
  requiresGitBashOnWindows?: boolean;
}

export class AcpAdapter implements AgentAdapter {
  readonly product: ProductId;
  readonly displayName: string;
  private readonly opts: AcpAdapterOptions;
  private customBinaryPath: string | null = null;

  constructor(opts: AcpAdapterOptions) {
    this.product = opts.product;
    this.displayName = opts.displayName;
    this.opts = opts;
  }

  // npm installs dsh as a cmd shim. Invoke its published Node entry point
  // directly, without a shell or interpolation of paths into command text.
  private command(binary: string, args: string[] = this.opts.args) {
    if (
      this.opts.product === 'deepseek-harness' &&
      /[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/i.test(binary)
    )
      return { file: process.execPath, args: [binary, ...args] };
    return { file: binary, args };
  }

  private readonly binaries = new BinaryCache();

  private resolveBinary(customPath = this.customBinaryPath) {
    return this.binaries.resolve(customPath || this.opts.command, () => this.findBinary(customPath));
  }

  private async findBinary(customPath: string | null): Promise<string | null> {
    if (customPath) return this.resolveShim(customPath);
    if (this.opts.command === process.execPath) return process.execPath;
    const w = await runTool(process.platform === 'win32' ? 'where.exe' : 'which', [this.opts.command], 4000);
    if (w.status === 0 && w.stdout) {
      const files = w.stdout.split(/\r?\n/).map((x) => x.trim());
      return this.resolveShim(files.find((f) => /\.(exe|cmd|com)$/i.test(f)) ?? files[0]);
    }
    return null;
  }

  private async resolveShim(file: string) {
    if (this.product !== 'deepseek-harness' || process.platform !== 'win32' || !/[\\/]dsh\.cmd$/i.test(file))
      return file;
    const dir = path.dirname(file);
    for (const parent of [path.join(dir, 'node_modules'), path.resolve(dir, '..')]) {
      const entry = path.join(parent, '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      if (
        await stat(entry).then(
          (s) => s.isFile(),
          () => false,
        )
      )
        return entry;
    }
    return null;
  }

  private async creationBinary(customPath?: string | null) {
    const binary = await this.resolveBinary(customPath);
    if (
      !binary ||
      !path.isAbsolute(binary) ||
      (process.platform === 'win32' && !/\.(exe|com)$/i.test(binary) && this.command(binary).file === binary)
    )
      return null;
    try {
      await access(binary, constants.X_OK);
      return (await stat(binary)).isFile() ? binary : null;
    } catch {
      return null;
    }
  }

  async canCreate(customBinaryPath?: string | null): Promise<boolean> {
    return !!(await this.creationBinary(customBinaryPath));
  }

  async prepareSession(input: PrepareAcpInput) {
    const binary = await this.creationBinary(input.customBinaryPath);
    if (!binary) throw new RangeError('找不到可执行的 ' + this.displayName + ' ACP 程序');
    const cmd = this.command(binary);
    const result = await prepareAcpSession(cmd.file, cmd.args, input);
    return {
      ...result,
      session: {
        ...result.session,
        surface: this.product + '-acp',
        onlineState: 'manual_collect' as const,
        capabilities: ACP_CAP,
      } satisfies DiscoveredSession,
    };
  }

  async probe(customBinaryPath?: string | null) {
    if (customBinaryPath !== undefined) this.customBinaryPath = customBinaryPath;
    const bin = await this.resolveBinary();
    if (!bin) {
      const hint = this.opts.requiresGitBashOnWindows
        ? `未在 PATH 检测到 ${this.opts.command}（Windows 版依赖 Git for Windows / Git Bash，纳入 M4 适配）`
        : `未在 PATH 检测到 ${this.opts.command}（纳入 M4 通用 ACP 适配）`;
      return {
        product: this.product,
        name: this.displayName,
        detectedStatus: 'not_installed' as const,
        version: null,
        binaryPath: null,
        detail: hint,
        capabilities: ACP_CAP,
      };
    }

    const cmd = this.command(bin, ['--version']);
    const ver = await runTool(cmd.file, cmd.args, 5000);
    if (ver.status !== 0) this.binaries.invalidate();
    return {
      product: this.product,
      name: this.displayName,
      detectedStatus: 'found' as const,
      version: (ver.stdout || ver.stderr || '').trim() || 'acp',
      binaryPath: bin,
      detail: `已发现 ${this.opts.command}，支持通过 ${this.opts.command} ${this.opts.args.join(' ')} 接入 ACP`,
      capabilities: ACP_CAP,
    };
  }

  async discover(
    projectPath?: string,
    binary?: string | null,
    requireCwd = false,
  ): Promise<DiscoveredSession[]> {
    const bin = await this.resolveBinary(binary);
    if (!bin) return [];

    const normCwd = projectPath
      ? normalizeWorkspacePath(projectPath, this.opts.requiresGitBashOnWindows ? 'git_bash' : 'windows')
          .canonical
      : process.cwd();

    const cmd = this.command(bin);
    const { send, wait, close } = openDiscovery(cmd.file, cmd.args, { product: this.product });
    try {
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientInfo: { name: 'agent-chat', version: '0.1.0' },
          clientCapabilities: {},
        },
      });
      const init = await wait(1);
      if (!init || init.error) return [];

      send({ jsonrpc: '2.0', id: 2, method: 'session/list', params: { cwd: normCwd } });
      const list = await wait(2);
      const sessions = ((list?.result as Record<string, unknown> | undefined)?.sessions ?? []) as Array<
        Record<string, unknown>
      >;
      return sessions
        .filter((s) => (s.sessionId || s.id) && (!requireCwd || !!s.cwd))
        .map((s) => ({
          nativeSessionId: String(s.sessionId ?? s.id),
          nativeTitle: String(
            s.title ?? `${this.displayName} ${String(s.sessionId ?? s.id).slice(-4)}`,
          ).slice(0, 80),
          projectPath: normalizeWorkspacePath(
            String(s.cwd || normCwd),
            this.opts.requiresGitBashOnWindows ? 'git_bash' : 'windows',
          ).canonical,
          surface: `${this.product}-acp`,
          onlineState: 'manual_collect' as const,
          capabilities: ACP_CAP,
        }));
    } finally {
      await close();
    }
  }

  async verify(binding: BindingRecord) {
    const bin = await this.resolveBinary();
    if (!bin) return { ok: false, onlineState: 'offline' as const, reason: `未安装 ${this.opts.command}` };
    return { ok: binding.status === 'active', onlineState: binding.onlineState };
  }

  private active = new Map<string, { sessionId: string; cancel: () => Promise<boolean> }>();

  async submit(input: SubmitDeliveryInput): Promise<SubmitDeliveryResult> {
    const sessionId = input.binding.nativeSessionId;
    const cwd = input.binding.projectPath;
    let cancelled = false,
      collecting = false,
      sent = false,
      mixed = false;
    let lastUpdate = 0,
      activity = false;
    let refusal: string | undefined;
    let promptError = false,
      promptId = 3;
    let pendingSupplement: import('./types.ts').Supplement | undefined;
    function acknowledge() {
      pendingSupplement?.settle('merged');
      pendingSupplement = undefined;
    }
    let text = '',
      messageId: string | undefined;
    let client: ReturnType<typeof openDiscovery> | undefined;
    let replacing = false,
      rejectedPlan = false;
    const questions = new AcpQuestions(input, () => collecting && !cancelled && !replacing);
    let patch: Awaited<ReturnType<typeof prepareDshQuestions>>;
    let resolveCancel!: (ok: boolean) => void;
    const confirmed = new Promise<boolean>((resolve) => {
      resolveCancel = resolve;
    });
    this.active.set(input.deliveryId, {
      sessionId,
      cancel: async () => {
        cancelled = true;
        questions.cancel();
        if (!sent) return true;
        client?.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
        return new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 2000);
          confirmed.then((ok) => {
            clearTimeout(timer);
            resolve(ok);
          });
        });
      },
    });
    try {
      const bin = await this.resolveBinary(input.customBinaryPath);
      if (!bin || !cwd || !sessionId)
        return { state: 'failed', errorText: '缺少 ACP 程序、工作目录或会话 ID' };
      const cmd = this.command(bin);
      if (
        this.product === 'deepseek-harness' &&
        cmd.file === process.execPath &&
        input.canAskOwner &&
        input.interaction
      ) {
        patch = await prepareDshQuestions(bin);
      }
      client = openDiscovery(cmd.file, patch ? [...cmd.args, '--patch', patch.file] : cmd.args, {
        product: this.product,
        deliveryId: input.deliveryId,
        ipc: patch ? (message, reply) => void questions.ipc(message, reply) : undefined,
        observe: (msg) => {
          if (!msg.method && msg.id === promptId) {
            collecting = false;
            questions.cancel();
          }
          if (msg.method === 'session/update') lastUpdate = Date.now();
          if (!collecting || cancelled || msg.method !== 'session/update') return;
          const p = msg.params as {
            sessionId: string;
            _meta?: { background?: boolean };
            update: {
              sessionUpdate: string;
              toolCallId?: string;
              rawInput?: unknown;
              status?: string;
              messageId?: string;
              content?: { type: string; text: string };
              _meta?: { background?: boolean };
            };
          };
          const u = p?.update;
          if (
            p?.sessionId === sessionId &&
            !p._meta?.background &&
            !u?._meta?.background &&
            u?.sessionUpdate === 'tool_call_update' &&
            u.toolCallId
          )
            questions.update(u.toolCallId, u.status, u.rawInput);
          if (
            p?.sessionId === sessionId &&
            !p._meta?.background &&
            !u?._meta?.background &&
            ['agent_message_chunk', 'tool_call', 'agent_thought_chunk'].includes(u?.sessionUpdate)
          )
            acknowledge();
          if (
            p?.sessionId === sessionId &&
            ['tool_call', 'tool_call_update', 'agent_thought_chunk'].includes(u?.sessionUpdate)
          )
            activity = true;
          if (
            p?.sessionId !== sessionId ||
            p._meta?.background ||
            u?._meta?.background ||
            u?.sessionUpdate !== 'agent_message_chunk' ||
            u.content?.type !== 'text' ||
            typeof u.content.text !== 'string'
          )
            return;
          if (u.messageId && messageId && u.messageId !== messageId) mixed = true;
          messageId ??= u.messageId;
          if (text.length + u.content.text.length > 64000) mixed = true;
          if (!mixed) text += u.content.text;
        },
        permission: async (params) => {
          const option = await questions.permission(params);
          if (option) activity = true;
          if (this.product === 'kimi-code' && option === 'plan_reject_and_exit') rejectedPlan = true;
          return option;
        },
      });
      const request = async (id: number, method: string, params: object, timeout = 10000) => {
        const result = client!.wait(id, timeout);
        client!.send({ jsonrpc: '2.0', id, method, params });
        const response = await result;
        if (method === 'session/prompt' && response?.error) {
          promptError = true;
          if (!text && !activity && !cancelled) refusal = promptRefusal(response.error);
        }
        if (!response || response.error || response.result == null) throw Error(method);
        return response.result;
      };
      const init = (await request(
        1,
        'initialize',
        { protocolVersion: 1, clientCapabilities: {} },
        30000,
      )) as {
        protocolVersion: number;
        agentCapabilities?: { loadSession?: boolean; sessionCapabilities?: { resume?: object } };
      };
      const caps = init.agentCapabilities;
      const method = caps?.sessionCapabilities?.resume
        ? 'session/resume'
        : caps?.loadSession === true
          ? 'session/load'
          : null;
      if (init.protocolVersion !== 1 || !method)
        return { state: 'failed', errorText: '对端不支持 ACP v1 原会话恢复' };
      const restored = (await request(2, method, { sessionId, cwd, mcpServers: [] })) as {
        sessionId?: string;
      };
      if (restored.sessionId && restored.sessionId !== sessionId) throw Error('session mismatch');
      // The restore ACK and trailing replay may arrive in separate pipe reads.
      const start = Date.now();
      do {
        await sleep(80);
        if (cancelled) return { state: 'cancelled' };
        if (Date.now() - start > 800) throw Error('session busy');
      } while (Date.now() - lastUpdate < 75);
      if (input.canSubmit?.() === false) return { state: 'cancelled' };
      collecting = sent = true;
      input.onRunning?.();
      // ACP allows one prompt at a time. Only an explicit supplement may cancel
      // generation. Resume on the same connection after a confirmed cancellation.
      let prompt = input.envelopeText;
      let result: { stopReason: string };
      for (;;) {
        let extra: import('./types.ts').Supplement | undefined;
        const timer = setInterval(() => {
          if (extra || cancelled) return;
          try {
            extra = input.takeSupplement?.();
            if (extra) {
              client!.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
              replacing = true;
              questions.cancel();
            }
          } catch {
            extra?.settle('defer');
            extra = undefined;
          }
        }, 250);
        try {
          result = (await request(
            promptId,
            'session/prompt',
            { sessionId, prompt: [{ type: 'text', text: prompt }] },
            0,
          )) as { stopReason: string };
          acknowledge();
        } catch (error) {
          pendingSupplement?.settle('unknown');
          extra?.settle('defer');
          throw error;
        } finally {
          clearInterval(timer);
        }
        if (!extra) break;
        if (cancelled || result.stopReason !== 'cancelled' || input.isRunning?.() === false) {
          extra.settle('defer');
          break;
        }
        prompt = '请在原任务基础上继续，结合以下补充：\n' + extra.text;
        promptId++;
        replacing = false;
        rejectedPlan = false;
        collecting = true;
        text = '';
        mixed = false;
        messageId = undefined;
        pendingSupplement = extra;
      }
      resolveCancel(result.stopReason === 'cancelled');
      if (cancelled || result.stopReason === 'cancelled') return { state: 'cancelled' };
      // Kimi ends the turn immediately after "Reject and Exit". There is no
      // assistant message to recover and the next queued turn can now run.
      if (rejectedPlan && result.stopReason === 'end_turn' && !text.trim())
        return { state: 'cancelled', reasonCode: 'passed', errorText: '已拒绝计划，本轮未执行' };
      if (mixed || result.stopReason !== 'end_turn' || !text.trim())
        return { state: 'ambiguous', errorText: '无法确认单一完整的 ACP 回答' };
      return { state: 'candidate', immediateReplyText: text.trim() };
    } catch {
      if (refusal) return { state: 'failed', errorText: refusal };
      if (!sent) return { state: 'failed', errorText: 'ACP 原会话恢复失败，未发送' };
      return {
        state: 'unknown_submit',
        errorText: promptError
          ? '原会话返回错误，未收到完整回复，未重发'
          : 'ACP 回传连接已中断，未收到完整回复，请核对原会话，未重发',
      };
    } finally {
      collecting = false;
      questions.cancel();
      resolveCancel(false);
      this.active.delete(input.deliveryId);
      await client?.close();
      await patch?.cleanup();
    }
  }

  async reconcile(): Promise<ReconcileResult> {
    return {
      state: 'unknown_submit',
      errorText: 'ACP v1 断线不自动补发遗漏通知，请核对原会话状态后再决定是否继续',
    };
  }

  async cancel(binding: BindingRecord, deliveryId: string) {
    const run = this.active.get(deliveryId);
    const cancelled = run?.sessionId === binding.nativeSessionId && (await run.cancel());
    return { cancelled, detail: cancelled ? '已停止 ACP 本轮' : '未收到 ACP 取消确认' };
  }
}

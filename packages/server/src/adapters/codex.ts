import { isSameWorkspacePath, normalizeWorkspacePath } from '@agent-chat/shared';
import { linkCodexSidebar } from './codex-sidebar.ts';
import { codexClient, CodexRun, listCodexThreads, recoverCodex } from './codex-rpc.ts';
import { verifyCreatedThread, codexAccountKey, codexModels, startCodexSession } from './codex-projects.ts';
import { CodexReaders } from './codex-readers.ts';
import { BinaryCache } from './binary-cache.ts';
import { runTool } from './process.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { BindingRecord, CapabilityDeclaration, ProductId } from '@agent-chat/shared';
import type {
  AgentAdapter,
  DiscoveredSession,
  ReconcileResult,
  SubmitDeliveryInput,
  SubmitDeliveryResult,
} from './types.ts';

const CODEX_CAP: CapabilityDeclaration = {
  discover: 'list',
  deliver: 'app_server',
  wake: 'verified',
  reply: 'native_turn',
  stream: false,
  cancel: 'protocol',
  idempotentSend: false,
  toolIsolation: 'host_policy',
};

const binaries = new BinaryCache();

export function locateCodexBinary(customPath?: string | null) {
  if (customPath && fs.existsSync(customPath)) return Promise.resolve(customPath);
  return binaries.resolve('codex', findBinary);
}

async function findBinary(): Promise<string | null> {
  const which = await runTool('where.exe', ['codex'], 4000);
  if (which.status === 0 && which.stdout) {
    const first = which.stdout.split(/\r?\n/)[0].trim();
    if (fs.existsSync(first)) return first;
  }
  const ps = await runTool(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      '(Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1).InstallLocation',
    ],
    6000,
  );
  if (ps.status === 0 && ps.stdout) {
    const exe = path.join(ps.stdout, 'app', 'resources', 'codex.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

// Uses a private stdio client. The desktop retains ownership of loaded threads.
export class CodexAdapter implements AgentAdapter {
  readonly product: ProductId = 'codex';
  readonly displayName = 'Codex';
  private customBinaryPath: string | null = null;
  private readonly readers = new CodexReaders();

  closeReaders() {
    return this.readers.close();
  }

  private async withClient<T>(
    binary: string | null | undefined,
    run: (client: ReturnType<typeof codexClient>) => Promise<T>,
  ) {
    const bin = await locateCodexBinary(binary);
    if (!bin) throw new RangeError('未找到 Codex，请在设置中检查连接');
    const client = codexClient(bin);
    try {
      await client.initialize();
      return await run(client);
    } catch (err) {
      if (err instanceof RangeError) throw err;
      throw new RangeError('Codex 请求失败，请检查登录状态和 App Server 版本，创建时请先核对原生对话');
    } finally {
      await client.close();
    }
  }

  creationModels(binary?: string | null) {
    return this.withClient(binary, async (client) => {
      await codexAccountKey(client);
      return codexModels(client);
    });
  }

  async verifyCreated(session: DiscoveredSession, binary?: string | null, projectName?: string) {
    const ok = await this.withClient(binary, (client) => verifyCreatedThread(client, session));
    if (ok && session.codexProject && projectName)
      linkCodexSidebar(session.codexProject, session.nativeSessionId, projectName);
    return ok;
  }

  createSession(
    input: Parameters<typeof startCodexSession>[1] & {
      onCreated?: (id: string, receipt: DiscoveredSession) => void;
    },
    binary?: string | null,
  ): Promise<DiscoveredSession> {
    return this.withClient(binary, async (client) => {
      const session = await startCodexSession(client, {
        ...input,
        onStarted: (receipt) =>
          input.onCreated?.(receipt.nativeSessionId, {
            ...receipt,
            surface: 'codex-app-server',
            onlineState: 'auto_reply',
            capabilities: CODEX_CAP,
          }),
      });
      linkCodexSidebar(session.codexProject, session.nativeSessionId, input.projectName);
      return {
        ...session,
        surface: 'codex-app-server',
        onlineState: 'auto_reply' as const,
        capabilities: CODEX_CAP,
      };
    });
  }

  async probe(customBinaryPath?: string | null) {
    if (customBinaryPath !== undefined && customBinaryPath !== this.customBinaryPath) {
      this.customBinaryPath = customBinaryPath;
      await this.closeReaders();
    }
    const bin = await locateCodexBinary(this.customBinaryPath);
    if (!bin) {
      return {
        product: this.product,
        name: this.displayName,
        detectedStatus: 'not_installed' as const,
        version: null,
        binaryPath: null,
        detail: '未检测到 codex CLI 或 Codex 桌面应用内置运行时',
        capabilities: CODEX_CAP,
      };
    }

    const ver = await runTool(bin, ['--version'], 6000);
    if (ver.status !== 0) binaries.invalidate();
    return {
      product: this.product,
      name: this.displayName,
      detectedStatus: 'found' as const,
      version: ver.stdout || 'unknown',
      binaryPath: bin,
      detail: '通过本机 App Server 自动投递并回读，无需另启助手或 daemon',
      capabilities: CODEX_CAP,
    };
  }

  async discover(projectPath?: string): Promise<DiscoveredSession[]> {
    const bin = await locateCodexBinary(this.customBinaryPath);
    if (!bin) return [];
    const threads = await this.readers.read(bin, listCodexThreads);
    return threads
      .filter(
        (t) =>
          !projectPath ||
          (t.cwd && isSameWorkspacePath(normalizeWorkspacePath(t.cwd), normalizeWorkspacePath(projectPath))),
      )
      .map((t) => ({
        model: t.model,
        effort: t.reasoningEffort ?? undefined,
        nativeSessionId: t.id,
        nativeTitle: (t.name || t.title || t.preview || 'Codex ' + t.id.slice(-4)).slice(0, 100),
        projectPath: t.cwd || '',
        surface: t.originator === 'Codex Desktop' ? 'codex-desktop' : 'codex-app-server',
        onlineState: 'auto_reply' as const,
        capabilities: CODEX_CAP,
      }));
  }

  async verify(binding: BindingRecord) {
    const ok = binding.status === 'active' && !!(await locateCodexBinary(this.customBinaryPath));
    return { ok, onlineState: ok ? ('auto_reply' as const) : ('offline' as const) };
  }

  private runs = new Map<string, CodexRun>();

  async submit(input: SubmitDeliveryInput): Promise<SubmitDeliveryResult> {
    const bin = await locateCodexBinary(input.customBinaryPath ?? this.customBinaryPath);
    if (!bin || !/^[a-f0-9-]{36}$/i.test(input.binding.nativeSessionId)) {
      return { state: 'failed', errorText: 'Codex 程序缺失或线程 ID 无效' };
    }
    const run = new CodexRun();
    this.runs.set(input.deliveryId, run);
    try {
      return await run.submit(bin, input);
    } finally {
      this.runs.delete(input.deliveryId);
    }
  }

  async reconcile(
    binding: BindingRecord,
    id: string,
    requestId: string | null,
    nativeOutput = false,
    customBinaryPath = this.customBinaryPath,
    supplements: string[] = [],
  ): Promise<ReconcileResult> {
    const bin = await locateCodexBinary(customBinaryPath);
    if (
      !bin ||
      !requestId ||
      (requestId !== 'agent-chat-' + id && !requestId.startsWith('agent-chat-' + id + ':answer:'))
    )
      return { state: 'unknown_submit' };
    try {
      return await this.readers.read(bin, (client) =>
        recoverCodex(client, binding.nativeSessionId, requestId, nativeOutput, supplements),
      );
    } catch {
      return { state: 'unknown_submit' };
    }
  }

  async cancel(_binding: BindingRecord, id: string) {
    return this.runs.get(id)?.cancel() ?? { cancelled: false, detail: '本地已停止，未打断其他桌面轮次' };
  }
}

export const DAEMON_UNAVAILABLE = '已入队，Codex 本机 daemon 未启动。请恢复原线程，无需重新发送。';

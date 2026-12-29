import { isSameWorkspacePath, normalizeWorkspacePath } from '@agent-chat/shared';
import { linkCodexSidebar } from './codex-sidebar.ts';
import { codexClient, CodexRun, listCodexThreads, recoverCodex } from './codex-rpc.ts';
import { verifyCreatedThread, codexAccountKey, codexModels, startCodexSession } from './codex-projects.ts';
import { runTool } from './process.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { BindingRecord, CapabilityDeclaration, ProductId } from '@agent-chat/shared';
import type { AgentAdapter, DiscoveredSession, ReconcileResult, SubmitDeliveryInput, SubmitDeliveryResult } from './types.ts';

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

export async function locateCodexBinary(customPath?: string | null): Promise<string | null> {
  if (customPath && fs.existsSync(customPath)) return customPath;
  const which = await runTool('where.exe', ['codex'], 4000);
  if (which.status === 0 && which.stdout) {
    const first = which.stdout.split(/\r?\n/)[0].trim();
    if (fs.existsSync(first)) return first;
  }
  const ps = await runTool(
    'powershell.exe',
    ['-NoProfile', '-Command', '(Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1).InstallLocation'],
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

  private async withClient<T>(binary: string | null | undefined, run: (client: ReturnType<typeof codexClient>) => Promise<T>) {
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
    return this.withClient(binary, async client => {
      await codexAccountKey(client);
      return codexModels(client);
    });
  }

  async verifyCreated(session:DiscoveredSession,binary?:string|null,projectName?:string) {
    const ok=await this.withClient(binary,client=>verifyCreatedThread(client,session));
    if (ok && session.codexProject && projectName)
      linkCodexSidebar(session.codexProject,session.nativeSessionId,projectName);
    return ok;
  }

  createSession(input: Parameters<typeof startCodexSession>[1] & {
    onCreated?:(id:string,receipt:DiscoveredSession)=>void
  }, binary?: string | null): Promise<DiscoveredSession> {
    return this.withClient(binary, async client => {
      const session=await startCodexSession(client, {...input,onStarted:receipt=>input.onCreated?.(receipt.nativeSessionId,{
        ...receipt,surface:'codex-app-server',onlineState:'auto_reply',capabilities:CODEX_CAP,
      })});
      linkCodexSidebar(session.codexProject,session.nativeSessionId,input.projectName);
      return {...session,surface:'codex-app-server',onlineState:'auto_reply' as const,capabilities:CODEX_CAP};
    });
  }

  async probe(customBinaryPath?: string | null) {
    if (customBinaryPath !== undefined) this.customBinaryPath = customBinaryPath;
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
    return {
      product:this.product, name:this.displayName, detectedStatus:'found' as const,
      version: ver.stdout || 'unknown', binaryPath:bin,
      detail:'通过本机 App Server 自动投递并回读，无需另启助手或 daemon',
      capabilities:CODEX_CAP,
    };
  }

  async discover(projectPath?:string):Promise<DiscoveredSession[]> {
    const bin=await locateCodexBinary(this.customBinaryPath);
    if (!bin) return [];
    const threads=await listCodexThreads(bin);
    return threads.filter(t=>!projectPath || (t.cwd && isSameWorkspacePath(
      normalizeWorkspacePath(t.cwd),normalizeWorkspacePath(projectPath)))).map(t=>({
        model:t.model, effort:t.reasoningEffort, nativeSessionId:t.id, nativeTitle:(t.name || t.title || t.preview || 'Codex '+t.id.slice(-4)).slice(0,100),
        projectPath:t.cwd || '', surface:t.originator==='Codex Desktop'?'codex-desktop':'codex-app-server',
        onlineState:'auto_reply' as const, capabilities:CODEX_CAP,
      }));
  }

  async verify(binding:BindingRecord) {
    const ok=binding.status==='active' && !!await locateCodexBinary(this.customBinaryPath);
    return {ok,onlineState:ok?'auto_reply' as const:'offline' as const};
  }

  private runs=new Map<string,CodexRun>();

  async submit(input:SubmitDeliveryInput):Promise<SubmitDeliveryResult> {
    const bin=await locateCodexBinary(input.customBinaryPath ?? this.customBinaryPath);
    if (!bin || !/^[a-f0-9-]{36}$/i.test(input.binding.nativeSessionId)) {
      return {state:'failed',errorText:'Codex 程序缺失或线程 ID 无效'};
    }
    const run=new CodexRun();
    this.runs.set(input.deliveryId,run);
    try { return await run.submit(bin,input); }
    finally { this.runs.delete(input.deliveryId); }
  }

  async reconcile(binding:BindingRecord,id:string,requestId:string|null,nativeOutput=false,customBinaryPath=this.customBinaryPath,supplements:string[]=[]):Promise<ReconcileResult> {
    const bin=await locateCodexBinary(customBinaryPath);
    if (!bin || requestId!=='agent-chat-'+id) return {state:'unknown_submit'};
    return recoverCodex(bin,binding.nativeSessionId,requestId,nativeOutput,supplements);
  }

  async cancel(_binding:BindingRecord,id:string) {
    return this.runs.get(id)?.cancel() ?? {cancelled:false,detail:'本地已停止，未打断其他桌面轮次'};
  }
}

// Legacy queue receipt compatibility for pre-upgrade records.
export function classifyQueueResult(res: Awaited<ReturnType<typeof runTool>>, deliveryId:string): SubmitDeliveryResult {
    // Per Section 04.1 & T04: warning + exit 0 may mean queued without resume; NEVER auto-resubmit!
    if (res.status === 0) {
      const output = `${res.stdout}\n${res.stderr}`;
      if (/message was queued, but could not resume thread [\w-]+: start a local daemon/i.test(output)) {
        return { state:'queued_not_woken', nativeRequestId:deliveryId,
          errorText:DAEMON_UNAVAILABLE };
      }
      const hasWarning = /warn|not loaded|could not resume/i.test(output);
      return {
        state: hasWarning ? 'queued_not_woken' : 'accepted',
        nativeRequestId: deliveryId,
        errorText: hasWarning ? `已入队但可能未唤醒：${(res.stderr || res.stdout).slice(0, 160)}` : null,
      };
    }

    if (res.status === 1 && /no rollout found for thread(?: id)?/i.test(res.stderr) && /-32603/.test(res.stderr)) {
      return { state: 'failed', errorText: '目标 Codex 线程不存在，未写入队列' };
    }
    return {
      state: 'unknown_submit',
      nativeRequestId: deliveryId,
      errorText: `codex queue 退出码 ${res.status}: ${(res.stderr || res.stdout).slice(0, 200)}`,
    };
}

export const DAEMON_UNAVAILABLE = '已入队，Codex 本机 daemon 未启动。请恢复原线程，无需重新发送。';

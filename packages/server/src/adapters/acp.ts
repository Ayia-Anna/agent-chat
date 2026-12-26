import { setTimeout as sleep } from 'node:timers/promises';
import { runTool, openDiscovery } from './process.ts';
import { normalizeWorkspacePath, type BindingRecord, type CapabilityDeclaration, type ProductId } from '@agent-chat/shared';
import type { AgentAdapter, DiscoveredSession, ReconcileResult, SubmitDeliveryInput, SubmitDeliveryResult } from './types.ts';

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

  private async resolveBinary(): Promise<string | null> {
    if (this.customBinaryPath) return this.customBinaryPath;
    if (this.opts.command === process.execPath) return process.execPath;
    const w = await runTool(process.platform === 'win32' ? 'where.exe' : 'which', [this.opts.command], 4000);
    if (w.status === 0 && w.stdout) {
      return w.stdout.split(/\r?\n/)[0].trim();
    }
    return null;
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

    const ver = await runTool(bin, ['--version'], 5000);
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

  async discover(projectPath?: string): Promise<DiscoveredSession[]> {
    const bin = await this.resolveBinary();
    if (!bin) return [];

    const normCwd = projectPath
      ? normalizeWorkspacePath(projectPath, this.opts.requiresGitBashOnWindows ? 'git_bash' : 'windows').canonical
      : process.cwd();

    const { send, wait, close } = openDiscovery(bin, this.opts.args);
    try {
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientInfo: { name: 'agent-chat', version: '0.1.0' }, clientCapabilities: {} },
      });
      const init = await wait(1);
      if (!init || init.error) return [];

      send({ jsonrpc: '2.0', id: 2, method: 'session/list', params: { cwd: normCwd } });
      const list = await wait(2);
      const sessions = ((list?.result as Record<string, unknown> | undefined)?.sessions ?? []) as Array<Record<string, unknown>>;
      return sessions.filter(s => s.sessionId || s.id).map((s) => ({
        nativeSessionId: String(s.sessionId ?? s.id),
        nativeTitle: String(s.title ?? `${this.displayName} ${String(s.sessionId ?? s.id).slice(-4)}`).slice(0, 80),
        projectPath: normalizeWorkspacePath(String(s.cwd || normCwd), this.opts.requiresGitBashOnWindows ? 'git_bash' : 'windows').canonical,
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

  private active = new Map<string, {sessionId:string; cancel:()=>Promise<boolean>}>();

  async submit(input: SubmitDeliveryInput): Promise<SubmitDeliveryResult> {
    const sessionId = input.binding.nativeSessionId;
    const cwd = input.binding.projectPath;
    let cancelled = false, collecting = false, sent = false, mixed = false;
    let lastUpdate = 0;
    let text = '', messageId: string | undefined;
    let client: ReturnType<typeof openDiscovery> | undefined;
    let interrupt!:()=>void;
    const interrupted=new Promise<void>(resolve=>{interrupt=resolve});
    let resolveCancel!: (ok:boolean)=>void;
    const confirmed = new Promise<boolean>(resolve => { resolveCancel = resolve; });
    this.active.set(input.deliveryId,{sessionId,cancel:async()=>{
      cancelled = true;
      interrupt();
      if (!sent) return true;
      client?.send({jsonrpc:'2.0',method:'session/cancel',params:{sessionId}});
      return new Promise<boolean>(resolve=>{
        const timer = setTimeout(()=>resolve(false),2000);
        confirmed.then(ok=>{clearTimeout(timer);resolve(ok);});
      });
    }});
    try {
      const bin = await this.resolveBinary();
      if (!bin || !cwd || !sessionId) return {state:'failed',errorText:'缺少 ACP 程序、工作目录或会话 ID'};
      const requests=new Set<string>();
      client = openDiscovery(bin,this.opts.args,msg=>{
        if (!msg.method && msg.id===3) collecting = false;
        if (msg.method === 'session/update') lastUpdate = Date.now();
        if (!collecting || cancelled || msg.method !== 'session/update') return;
        const p = msg.params as {sessionId:string;_meta?:{background?:boolean};update:{
          sessionUpdate:string; messageId?:string; content?:{type:string;text:string};_meta?:{background?:boolean}
        }};
        const u = p?.update;
        if (p?.sessionId !== sessionId || p._meta?.background || u?._meta?.background ||
            u?.sessionUpdate !== 'agent_message_chunk' || u.content?.type !== 'text' || typeof u.content.text !== 'string') return;
        if (u.messageId && messageId && u.messageId !== messageId) mixed = true;
        messageId ??= u.messageId;
        if (text.length + u.content.text.length > 64000) mixed = true;
        if (!mixed) text += u.content.text;
      },4*1024*1024,async params=>{
        if(!collecting||cancelled||params.sessionId!==sessionId||!input.requestPermission)return;
        const call=params.toolCall as {toolCallId:string;title:string;kind?:string;rawInput?:unknown;content?:Array<{type:string;path?:string;newText?:string}>;_meta?:{background?:boolean}};
        const options=params.options as {kind:string;optionId:string}[];
        if(!call?.toolCallId||requests.has(call.toolCallId)||call._meta?.background||
          (params._meta as {background?:boolean})?.background||!Array.isArray(options))return;
        // Kimi sends a structured diff instead of rawInput. Never auto-approve this shape.
        if(call.rawInput==null && !(this.product==='kimi-code' && Array.isArray(call.content) &&
          call.content.some(c=>c.type==='diff' && typeof c.path==='string' && typeof c.newText==='string')))return;
        const once=options.filter(o=>o.kind==='allow_once');
        if(once.length!==1||typeof once[0].optionId!=='string'||options.filter(x=>x.optionId===once[0].optionId).length!==1)return;
        const detail=JSON.stringify(call,null,2);
        if(detail.length>16000)return;
        requests.add(call.toolCallId);
        const ok=await Promise.race([interrupted,
          input.requestPermission(String(call.title||'工具').slice(0,100),detail,call.rawInput==null?undefined:call.kind)]);
        if(!collecting||cancelled)return;
        if(ok)return once[0].optionId;
        const reject=options.filter(o=>o.kind==='reject_once');
        if(reject.length===1&&typeof reject[0].optionId==='string'&&
          options.filter(o=>o.optionId===reject[0].optionId).length===1)return reject[0].optionId;
      });
      const request = async (id:number,method:string,params:object,timeout = 10000) => {
        const result = client!.wait(id,timeout);
        client!.send({jsonrpc:'2.0',id,method,params});
        const response = await result;
        if (!response || response.error || response.result == null) throw Error(method);
        return response.result;
      };
      const init = await request(1,'initialize',{protocolVersion:1,clientCapabilities:{}}) as {
        protocolVersion:number; agentCapabilities?:{loadSession?:boolean;sessionCapabilities?:{resume?:object}}
      };
      const caps = init.agentCapabilities;
      const method = caps?.sessionCapabilities?.resume ? 'session/resume' : caps?.loadSession === true ? 'session/load' : null;
      if (init.protocolVersion !== 1 || !method) return {state:'failed',errorText:'对端不支持 ACP v1 原会话恢复'};
      const restored = await request(2,method,{sessionId,cwd,mcpServers:[]}) as {sessionId?:string};
      if (restored.sessionId && restored.sessionId !== sessionId) throw Error('session mismatch');
      // The restore ACK and trailing replay may arrive in separate pipe reads.
      const start = Date.now();
      do {
        await sleep(80);
        if (cancelled) return {state:'cancelled'};
        if (Date.now()-start>800) throw Error('session busy');
      } while (Date.now()-lastUpdate<75);
      if(input.canSubmit?.()===false)return {state:'cancelled'};
      collecting = sent = true;
      input.onRunning?.();
      const result = await request(3,'session/prompt',{sessionId,prompt:[{type:'text',text:input.envelopeText}]},90000) as {stopReason:string};
      resolveCancel(result.stopReason==='cancelled');
      if (cancelled || result.stopReason==='cancelled') return {state:'cancelled'};
      if (mixed || result.stopReason!=='end_turn' || !text.trim()) return {state:'ambiguous',errorText:'无法确认单一完整的 ACP 回答'};
      return {state:'candidate',immediateReplyText:text.trim()};
    } catch {
      return {state:sent?'unknown_submit':'failed',errorText:sent?'ACP 提交后中断，未重发':'ACP 原会话恢复失败，未发送'};
    } finally {
      collecting=false;
      resolveCancel(false);
      this.active.delete(input.deliveryId);
      await client?.close();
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
    const cancelled = run?.sessionId === binding.nativeSessionId && await run.cancel();
    return {cancelled, detail:cancelled?'已停止 ACP 本轮':'未收到 ACP 取消确认'};
  }
}

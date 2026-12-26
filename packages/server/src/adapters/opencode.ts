import {nativeHint} from '../native-exports.ts';
import {openOutputs,discussionPrefix,type ToolPart} from '../outputs.ts';
import { isSameWorkspacePath, normalizeWorkspacePath } from '@agent-chat/shared';
import { runTool } from './process.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { BindingRecord, CapabilityDeclaration, ProductId } from '@agent-chat/shared';
import type { AgentAdapter, DiscoveredSession, ReconcileResult, SubmitDeliveryInput, SubmitDeliveryResult } from './types.ts';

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
    this.baseUrl = opts?.baseUrl ?? (process.platform === 'win32' ? 'http://127.0.0.1:28894' : 'http://127.0.0.1:49374');
    this.authHeader = opts?.authHeader ?? null;
  }

  get access() { return {endpoint:this.baseUrl, configured:!!this.authHeader}; }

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
        redirect: 'error', headers: this.headers(),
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

  private editingRules=false;
  async sessionRules(session:string,change?:{expected:string;permissions:unknown[]}){
    if(this.editingRules)throw new RangeError('正在更新规则，请稍后再试');
    const url=this.baseUrl+'/api/session/'+encodeURIComponent(session);
    const headers=this.headers(true);
    const read=async()=>{
      const response=await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(5000)});
      if(!response.ok)throw new RangeError('读取 OpenCode 权限失败');
      const {data}=await response.json() as {data:{id:string;permissions?:unknown[]}};
      if(data.id!==session||!Array.isArray(data.permissions??[]))throw new RangeError('原会话权限格式不兼容');
      return data.permissions??[];
    };
    if(!change)return read();
    this.editingRules=true;
    try{
      if(JSON.stringify(await read())!==change.expected)throw new RangeError('权限已被修改，请重新打开');
      const r=await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(5000),method:'PATCH',
        body:JSON.stringify({permissions:change.permissions})});
      if(!r.ok)throw new RangeError('OpenCode 拒绝更改权限');
      const actual=await read();
      if(JSON.stringify(actual)!==JSON.stringify(change.permissions))throw new RangeError('权限回读不一致，请核对原会话');
      return actual;
    }finally{this.editingRules=false}
  }

  async modelSettings(session:string, change?:{providerID:string;id:string;variant?:string}){
    const base=this.baseUrl, headers=this.headers();
    const root=base+'/api/session/'+encodeURIComponent(session);
    const get=async(url:string)=>{
      const response=await fetch(url,{redirect:'error',headers,signal:AbortSignal.timeout(5000)});
      if(!response.ok)throw new RangeError('读取 OpenCode 模型失败 '+response.status);
      return (await response.json() as {data:unknown}).data;
    };
    if(change){
      const response=await fetch(root+'/model',{method:'POST',redirect:'error',headers:this.headers(true),
        body:JSON.stringify({model:change}),signal:AbortSignal.timeout(8000)});
      if(!response.ok)throw new RangeError('OpenCode 未接受模型设置 '+response.status);
    }
    const [sessionInfo,models]=await Promise.all([get(root),get(base+'/api/model')]);
    type Model={providerID:string;id:string;enabled:boolean;limit?:{context?:number};contextWindow?:number;variants?:{id:string}[]};
    return {...openProfile((sessionInfo as {model?:unknown}).model),options:(models as Model[]).filter(m=>m.enabled!==false)
      .map(m=>({id:m.providerID+'/'+m.id,contextWindow:m.limit?.context??m.contextWindow,efforts:m.variants?.map(v=>v.id)??[]}))};
  }

  async discover(projectPath?: string): Promise<DiscoveredSession[]> {
    try {
      const res = await fetch(`${this.baseUrl}/api/session`, {
        redirect: 'error', headers: this.headers(),
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return [];
      const payload = (await res.json()) as { data?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
      const items = Array.isArray(payload) ? payload : payload.data ?? [];
      return items
        .filter((s) => {
          const dir = String(s.directory ?? s.projectPath ?? '');
          return Boolean(s.id) && (!projectPath || (!dir || isSameWorkspacePath(normalizeWorkspacePath(dir), normalizeWorkspacePath(projectPath))));
        })
        .map((s) => ({
          ...openProfile(s.model), nativeSessionId: String(s.id),
          nativeTitle: String(s.title ?? `OpenCode ${String(s.id).slice(-4)}`).slice(0, 80),
          projectPath: String(s.directory ?? s.projectPath ?? ''),
          surface: 'opencode-v2',
          onlineState: 'deliver_only' as const,
          capabilities: OPENCODE_CAP,
        }));
    } catch {
      return [];
    }
  }

  async verify(binding: BindingRecord) {
    try {
      const res = await fetch(`${this.baseUrl}/api/session/${encodeURIComponent(binding.nativeSessionId)}`, {
        redirect: 'error', headers: this.headers(),
        signal: AbortSignal.timeout(3000),
      });
      if (res.status === 404) return { ok: false, onlineState: 'offline' as const, reason: 'SessionNotFoundError (404)' };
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
      const res = await fetch(`${this.baseUrl}/api/session/${encodeURIComponent(input.binding.nativeSessionId)}/prompt`, {
        method: 'POST',
        redirect: 'error', headers: this.headers(true),
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          id: msgId,
          text: (input.outputDir?nativeHint(input.outputDir):discussionPrefix('opencode',input.allowExports))+input.envelopeText,
          files:input.files?.length?input.files:undefined,
          metadata: {
            agentChatDeliveryId: input.deliveryId,
            agentChatRoomId: input.roomId,
          },
          delivery: 'queue',
          resume,
        }),
      });

      if (res.status === 404) {
        return { state: 'failed', errorText: 'OpenCode 会话不存在 (404)，拒绝创建替代会话' };
      }
      if ([400,401,403,422].includes(res.status)) {
        return {state:'failed',errorText:`OpenCode 拒绝请求 (HTTP ${res.status})，请核对本机认证和参数`};
      }
      if (res.status === 409) {
        return { state: 'ambiguous', nativeRequestId: msgId, errorText: '消息 ID 冲突 (409)，停止自动重发' };
      }
      if (!res.ok) {
        return { state: 'unknown_submit', nativeRequestId: msgId, errorText: `OpenCode prompt HTTP ${res.status}` };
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

  async reconcile(binding: BindingRecord, _deliveryId: string, nativeRequestId: string | null,nativeOutput=false): Promise<ReconcileResult> {
    try {
      const inboxRes = await fetch(`${this.baseUrl}/api/session/${encodeURIComponent(binding.nativeSessionId)}/inbox`, {
        redirect: 'error', headers: this.headers(),
        signal: AbortSignal.timeout(4000),
      });
      if (inboxRes.ok) {
        const payload = (await inboxRes.json()) as { data?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
        const items = Array.isArray(payload) ? payload : payload.data ?? [];
        if (nativeRequestId && items.some((i) => i.id === nativeRequestId)) {
          return { state: 'queued_not_woken', errorText: '消息仍在 OpenCode 收件箱队列中等待执行' };
        }
      }
      if (!inboxRes.ok) return {state:'unknown_submit'};
      if (nativeRequestId !== 'msg_' + _deliveryId) return {state:'ambiguous'};
      const history = await fetch(this.baseUrl + '/api/session/' + encodeURIComponent(binding.nativeSessionId) + '/message?order=desc&limit=100', {
        redirect:'error', headers:this.headers(), signal:AbortSignal.timeout(4000),
      });
      if (!history.ok) return {state:'unknown_submit'};
      const entries=(await history.json() as {data: Entry[]}).data;
      const tools:ToolPart[]=[];
      const result=matchAnswer(entries,nativeRequestId,tools);
      if(result.state!=='candidate')return result;
      // Native jobs write to the per-delivery directory. Never re-export arbitrary write inputs.
      if(nativeOutput)return {...result,replyText:result.replyText||'原生工具已结束'};
      const {body,uploads}=await openOutputs(tools,result.replyText??'',hash=>
        fetch(this.baseUrl+'/api/experimental/media/'+hash,{headers:this.headers(),redirect:'error',signal:AbortSignal.timeout(6000)}));
      return body?{...result,replyText:body,uploads}:{state:'ambiguous'};
    } catch (err) {
      return { state: 'unknown_submit', errorText: `对账失败：${String(err)}` };
    }
  }

  async cancel(binding: BindingRecord, _deliveryId: string, nativeRequestId: string | null): Promise<{ cancelled: boolean; detail: string }> {
    if (!nativeRequestId) {
      return { cancelled: false, detail: '无原生 inboxID，无法撤销队列项' };
    }
    try {
      // Only delete unexecuted inbox item; never blindly interrupt non-exclusive session (Section 04.4)
      const res = await fetch(
        `${this.baseUrl}/api/session/${encodeURIComponent(binding.nativeSessionId)}/inbox/${encodeURIComponent(nativeRequestId)}`,
        {
          method: 'DELETE',
          redirect: 'error', headers: this.headers(),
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
  type: string; id?: string; finish?: string; outcome?: string; error?: unknown;
  metadata?:{source?:string;jobID?:string;state?:string};
  time?: {completed?: number}; content?: ToolPart[];
}
export function matchAnswer(desc: Entry[], requestId: string,tools:ToolPart[]=[]): ReconcileResult {
  if (!Array.isArray(desc)) return {state:'unknown_submit'};
  const i = desc.findIndex(m => m.id === requestId && m.type === 'user');
  if (i < 0) return {state:'unknown_submit'};
  let reply = '';
  const jobs=new Set<string>();
  let assistantFailed = false;
  for (const entry of desc.slice(0,i).reverse()) {
    // Image jobs resume the same turn through a synthetic notification after a preliminary stop.
    if(entry.type==='synthetic'){
      const meta=entry.metadata;
      if(meta?.source!=='generate_image'||!meta.jobID||!jobs.delete(meta.jobID))return {state:'ambiguous'};
      reply='';
      continue;
    }
    if (entry.type === 'idle') {
      if(jobs.size&&entry.outcome==='succeeded')continue;
      if (entry.outcome === 'failed' || entry.outcome === 'interrupted') {
        return {state:'failed',errorText:'OpenCode 轮次失败或已中断，请在原会话核对服务商额度与错误详情'};
      }
      if (entry.outcome !== 'succeeded' || assistantFailed) return {state:'ambiguous'};
      return reply||tools.length ? {state:'candidate',replyText:reply} : {state:'ambiguous'};
    }
    if (entry.type !== 'assistant' || reply) return {state:'ambiguous'};
    if (entry.finish === 'error' || entry.error) {
      assistantFailed = true;
      continue;
    }
    for(const part of entry.content??[]){
      if(part.type!=='tool')continue;
      tools.push(part);
      for(const call of part.state?.metadata?.toolCalls??[]){
        if(call.tool==='generate_image'&&call.status==='completed'&&call.metadata?.jobID)jobs.add(call.metadata.jobID);
      }
    }
    if (entry.finish === 'tool-calls') continue;
    if (entry.finish !== 'stop' || !entry.time?.completed) return {state:'running'};
    reply = (entry.content ?? []).filter(c=>c.type==='text' && typeof c.text==='string').map(c=>c.text).join('').trim();
  }
  return {state:'running'};
}

function openProfile(raw:unknown){
  const m=raw as {providerID?:string;id?:string;variant?:string}|null;
  return m?.providerID && m.id ? {model:m.providerID+'/'+m.id, effort:m.variant} : {};
}

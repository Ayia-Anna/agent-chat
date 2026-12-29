import fs from 'node:fs';
import path from 'node:path';
import { roomFiles, toolContent } from './mcp-files.ts';
import { askOwner, waitForOwner } from './owner-question.ts';
import { createHash } from 'node:crypto';
import { mcpPathHint } from './native-exports.ts';
import { generateSecretToken } from '@agent-chat/shared';
import type { CapabilityDeclaration, ProductId } from '@agent-chat/shared';
import type { RoomStore } from './store.ts';
import type { RoomScheduler } from './scheduler.ts';

/**
 * MCP Server for Agent Chat (Sections 05, 09, 11, T07, T17):
 * - Supports BOTH MCP 2026-07-28 stateless requests (`_meta.protocolVersion`) AND
 *   legacy initialize/notifications/initialized stdio handshake.
 * - Never trusts model-supplied `sender` alone: verifies bindingId + nativeSessionId +
 *   active membership + optional Hook correlation evidence in shared-process mode.
 * - Exposes ONLY scoped room tools (`room_join`, `room_members`, `room_read`,
 *   `room_reply`, `room_ask`, `room_read_artifact`) — no global search, no arbitrary
 *   thread send, no privilege escalation, no approval tools.
 */

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'room_join',
    description: '使用一次性配对码将当前根对话登记到 Agent Chat（仅限根会话，不接受子会话）。',
    inputSchema: {
      type: 'object',
      required: ['code', 'product', 'nativeSessionId', 'nativeTitle'],
      properties: {
        code: { type: 'string' },
        product: { type: 'string' },
        nativeSessionId: { type: 'string' },
        rootSessionId: { type: 'string' },
        nativeTitle: { type: 'string' },
        projectPath: { type: 'string' },
        surface: { type: 'string' },
      },
    },
  },
  {
    name: 'room_members',
    description: '列出当前绑定所属房间内有权看见的会话成员、群昵称与能力。',
    inputSchema: {
      type: 'object',
      required: ['roomId', 'bindingId', 'nativeSessionId'],
      properties: {
        roomId: { type: 'string' },
        bindingId: { type: 'string' },
        nativeSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'room_read',
    description: '读取分配给当前绑定的单次投递正文（需通过身份与代次核验）。',
    inputSchema: {
      type: 'object',
      required: ['deliveryId', 'bindingId', 'nativeSessionId'],
      properties: {
        deliveryId: { type: 'string' },
        bindingId: { type: 'string' },
        nativeSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'room_reply',
    description: '针对指定投递提交可公开的最终回答（同一投递仅发布一次）。',
    inputSchema: {
      type: 'object',
      required: ['deliveryId', 'bindingId', 'nativeSessionId'],
      properties: {
        deliveryId: { type: 'string' },
        bindingId: { type: 'string' },
        nativeSessionId: { type: 'string' },
        text: { type: 'string', description: '发言正文，pass=true 时省略' },
        pass: { type: 'boolean', description: '本次选择不发言' },
        quoteSeq: { type: 'integer', minimum: 1, description: '要引用的群内消息序号' },
        omitMention: { type: 'boolean', description: '引用时省略默认作者称呼' },
        filePaths: {
          type: 'array',
          maxItems: 6,
          items: { type: 'string' },
          description: '回传附件的项目相对路径或绝对路径。',
        },
        attachments: {
          type: 'array',
          maxItems: 6,
          description: '可选附件，data 为原始 Base64，不接受路径或网址，合计最多 16 MiB',
          items: {
            type: 'object',
            required: ['name', 'data'],
            properties: { name: { type: 'string' }, data: { type: 'string' } },
          },
        },
        challenge: { type: 'string', description: 'room_read 返回的一次性回复凭证' },
        refs: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'room_ask',
    description:
      '向另一位会话成员提问，或在 Antigravity 中向房主提问（targetMemberId 为 owner，需传本轮 deliveryId、challenge 和固定 requestId，pending 时原样重试）。',
    inputSchema: {
      type: 'object',
      required: ['roomId', 'bindingId', 'nativeSessionId', 'targetMemberId', 'question'],
      properties: {
        roomId: { type: 'string' },
        bindingId: { type: 'string' },
        nativeSessionId: { type: 'string' },
        targetMemberId: { type: 'string' },
        question: { type: 'string' },
        deliveryId: { type: 'string' },
        challenge: { type: 'string', description: '向房主提问时传入 room_read 的回复凭证，不消耗凭证' },
        options: { type: 'array', items: { type: 'string' }, description: '给房主的可选答案' },
        multiple: { type: 'boolean', description: '房主可多选' },
        requestId: { type: 'string', description: '同一次提问重试请沿用同一标识，新的提问请换新标识' },
      },
    },
  },
  {
    name: 'room_read_artifact',
    description:
      '用 file:附件ID 或 next 读取可见附件，也可按授权 ID 读取完整上下文，或用 history:序号 读取群聊原文、members 读取本群成员清单，用清单内 nativeArtifactId 读取该会话近期可见正文。',
    inputSchema: {
      type: 'object',
      required: ['artifactId', 'roomId', 'bindingId', 'nativeSessionId'],
      properties: {
        artifactId: { type: 'string' },
        roomId: { type: 'string' },
        bindingId: { type: 'string' },
        nativeSessionId: { type: 'string' },
      },
    },
  },
];

export interface McpServerOptions {
  requireHookEvidenceInSharedProcess?: boolean;
}

function toolResponse(id: unknown, out: Record<string, unknown>) {
  return { jsonrpc: '2.0', id, result: { isError: !out.ok, content: toolContent(out) } };
}

export class AgentChatMcpHandler {
  private readonly store: RoomStore;
  private readonly scheduler: RoomScheduler;
  private readonly opts: McpServerOptions;

  constructor(store: RoomStore, scheduler: RoomScheduler, opts: McpServerOptions = {}) {
    this.store = store;
    this.scheduler = scheduler;
    this.opts = opts;
  }

  /** Handle a JSON-RPC 2.0 MCP message (supports both 2026-07-28 stateless and legacy stateful handshake). */
  handleJsonRpc(msg: Record<string, unknown>): Record<string, unknown> | null {
    const id = msg.id;
    const method = String(msg.method ?? '');
    const params = (msg.params as Record<string, unknown> | undefined) ?? {};

    // Notifications have no id
    if (method === 'notifications/initialized' || id === undefined) {
      return null;
    }

    if (method === 'initialize') {
      const requestedVer = String(params.protocolVersion ?? '2026-07-28');
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requestedVer,
          serverInfo: { name: 'agent-chat-mcp', version: '0.1.0' },
          capabilities: { tools: {} },
        },
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (method === 'tools/call') {
      const name = String(params.name ?? '');
      const args = (params.arguments as Record<string, unknown> | undefined) ?? {};
      return toolResponse(id, this.callTool(name, args));
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  async handleHttpRpc(msg: Record<string, unknown>, stopped: () => boolean) {
    const params = msg.params as Record<string, unknown> | undefined;
    const args = params?.arguments as Record<string, unknown> | undefined;
    if (
      msg.id === undefined ||
      msg.method !== 'tools/call' ||
      params?.name !== 'room_ask' ||
      args?.targetMemberId !== 'owner'
    )
      return this.handleJsonRpc(msg);
    const out = this.callTool('room_ask', args);
    return toolResponse(msg.id, out.pending ? await waitForOwner(this.store, args, out, stopped) : out);
  }

  private verifyCaller(
    bindingId: string,
    nativeSessionId: string,
    toolName: string,
    queued = false,
  ):
    | { ok: true; binding: NonNullable<ReturnType<RoomStore['getBinding']>> }
    | { ok: false; error: string; queueReply?: boolean } {
    const binding = this.store.getBinding(bindingId);
    if (!binding || binding.status !== 'active') {
      return { ok: false, error: '绑定不存在或已撤销' };
    }
    if (this.store.getConnectorConfig(binding.product, binding.isDemo)?.enabled === false)
      return { ok: false, error: '连接已停用' };
    if (binding.nativeSessionId !== nativeSessionId) {
      return { ok: false, error: '会话身份不匹配，拒绝跨会话访问（T07）' };
    }
    if (queued) {
      if (binding.product !== 'antigravity' || binding.isDemo || toolName !== 'room_reply')
        return { ok: false, error: '无效的离线回复' };
    } else if (this.opts.requireHookEvidenceInSharedProcess ?? !binding.isDemo) {
      const hasEvidence = this.store.consumeHookEvidence(binding.product, nativeSessionId, toolName);
      if (!hasEvidence) {
        return {
          ok: false,
          queueReply: binding.product === 'antigravity' && toolName === 'room_reply',
          error: '共享 MCP 进程缺少宿主 Hook 会话关联证据，拒绝读取或自动发布（T07）',
        };
      }
    }
    return { ok: true, binding };
  }

  // The root hook and stdio peer must have agreed at capture time. A queued
  // answer still needs the original, unspent DB challenge at publication time.
  // Only the local service calls this method. It is not an MCP tool.
  collectReplies(dir: string, port: number, only?: string) {
    const prefix = 'reply-' + port + '-';
    const grants = 'reply-grant-' + port + '-';
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (only && name !== prefix + only + '.json') continue;
      const file = path.join(dir, name);
      try {
        if (name.startsWith(grants) && name.endsWith('.json')) {
          if (Date.now() - fs.statSync(file).mtimeMs > 60000) fs.unlinkSync(file);
          continue;
        }
        if (!name.startsWith(prefix) || !/^del_[a-f0-9]{12}\.json$/.test(name.slice(prefix.length))) continue;
        const id = name.slice(prefix.length, -5);
        const d = this.store.getDelivery(id);
        if (!d) continue; // A separate database may use the same service port.
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 32 * 1024 * 1024) continue;
        const { grant, at, args } = JSON.parse(fs.readFileSync(file, 'utf8'));
        const binding = this.store.getBinding(d.bindingId);
        if (
          !binding ||
          binding.product !== 'antigravity' ||
          binding.isDemo ||
          args?.deliveryId !== id ||
          args.bindingId !== d.bindingId ||
          args.nativeSessionId !== binding.nativeSessionId ||
          grant?.conversationId !== binding.nativeSessionId ||
          !Number.isSafeInteger(at) ||
          !Number.isSafeInteger(grant.at) ||
          at < grant.at ||
          at - grant.at > 30000
        )
          continue;
        if (
          d.state === 'published' ||
          d.state === 'cancelled' ||
          d.state === 'failed' ||
          d.review === 'closed' ||
          binding.status !== 'active' ||
          binding.bindingEpoch !== d.bindingEpoch ||
          this.store.getMember(d.targetMemberId)?.leftAt
        ) {
          fs.unlinkSync(file);
          continue;
        }
        if (
          this.store.getConnectorConfig('antigravity')?.enabled === false ||
          this.store.getRoom(d.roomId)?.status !== 'active' ||
          this.store.getMember(d.targetMemberId)?.paused
        )
          continue;
        if (
          !this.store.db
            .prepare('SELECT 1 FROM reply_challenges WHERE delivery_id=? AND challenge=?')
            .get(id, String(args.challenge ?? ''))
        ) {
          fs.unlinkSync(file);
          continue;
        }
        const result = this.invoke('room_reply', args, true, !!only && d.review === 'check');
        if (result.ok) fs.unlinkSync(file);
      } catch {
        /* A temporary lock must not lose a reply or block other rooms. */
      }
    }
  }

  callTool(name: string, args: Record<string, unknown>): Record<string, unknown> {
    return this.invoke(name, args, false);
  }

  private invoke(
    name: string,
    args: Record<string, unknown>,
    queued: boolean,
    historyOnly = false,
  ): Record<string, unknown> {
    if (name === 'room_join') {
      const defaultCap: CapabilityDeclaration = {
        discover: 'pair',
        deliver: 'mcp_inbox',
        wake: 'unverified',
        reply: 'explicit_mcp',
        stream: false,
        cancel: 'manual',
        idempotentSend: false,
        toolIsolation: 'host_policy',
      };
      const res = this.store.claimPairing(String(args.code ?? ''), {
        product: String(args.product ?? 'antigravity') as ProductId,
        nativeSessionId: String(args.nativeSessionId ?? ''),
        rootSessionId: args.rootSessionId ? String(args.rootSessionId) : undefined,
        nativeTitle: String(args.nativeTitle ?? '未命名对话'),
        projectPath: String(args.projectPath ?? ''),
        surface: String(args.surface ?? 'mcp-client'),
        capabilities: defaultCap,
      });
      return res.ok
        ? { ok: true, pairing: res.pairing, notice: '已提交认领，请在 Agent Chat 桌面端核对配对指纹并确认。' }
        : { ok: false, error: res.error };
    }

    const bindingId = String(args.bindingId ?? '');
    const nativeSessionId = String(args.nativeSessionId ?? '');
    const verified = this.verifyCaller(bindingId, nativeSessionId, name, queued);
    if (!verified.ok) return verified;
    const { binding } = verified;

    if (name === 'room_members') {
      const roomId = String(args.roomId ?? '');
      const members = this.store.listMembers(roomId, false);
      const self = members.find((m) => m.bindingId === binding.id);
      if (!self) return { ok: false, error: '当前绑定不是该房间活跃成员' };
      return {
        ok: true,
        selfMemberId: self.memberId,
        members: members.map((m) => ({
          memberId: m.memberId,
          displayName: m.displayName,
          product: m.product,
          sessionTail: m.sessionTail,
          onlineState: m.onlineState,
          paused: m.paused,
        })),
      };
    }

    const live = !binding.isDemo;
    const takeGrant = (id: string) =>
      !live ||
      this.store.db
        .prepare('DELETE FROM tool_grants WHERE delivery_id=? AND tool=? AND expires_at>?')
        .run(id, name, new Date().toISOString()).changes === 1;
    if (name === 'room_read') {
      const deliveryId = String(args.deliveryId ?? '');
      const del = this.store.getDelivery(deliveryId);
      if (!del) return { ok: false, error: '投递不存在' };
      if (del.bindingId !== binding.id || del.bindingEpoch !== binding.bindingEpoch) {
        return { ok: false, error: '投递不属于当前绑定或绑定代次已失效，拒绝返回正文' };
      }
      const member = this.store.getMember(del.targetMemberId);
      if (
        !member ||
        member.leftAt ||
        member.paused ||
        del.state === 'cancelled' ||
        this.store.getRoom(del.roomId)?.status !== 'active' ||
        !this.store.db
          .prepare(
            `SELECT 1 FROM rounds r JOIN topics t ON t.id=r.topic_id
            WHERE r.id=? AND t.schedule_epoch=? AND (t.deadline_at IS NULL OR t.deadline_at>?)`,
          )
          .get(del.roundId, del.scheduleEpoch, new Date().toISOString())
      ) {
        return { ok: false, error: '成员不可用或投递已取消，拒绝返回正文' };
      }
      if (
        ['recorded', 'pending', 'waiting_approval', 'failed', 'published'].includes(del.state) ||
        !takeGrant(deliveryId)
      ) {
        return { ok: false, error: '无法读取已终结或缺少宿主单次证据的投递' };
      }
      const challenge = live ? generateSecretToken(24) : undefined;
      if (challenge) {
        this.store.db
          .prepare('INSERT OR REPLACE INTO reply_challenges VALUES (?,?)')
          .run(deliveryId, challenge);
        // An authenticated read proves receipt even if the notifier lost its acknowledgement.
        if (
          binding.product === 'antigravity' &&
          ['queued_not_woken', 'submitting', 'unknown_submit'].includes(del.state)
        )
          this.store.updateDeliveryState(deliveryId, { state: 'accepted', errorText: null });
        else if (!del.recipientRead)
          this.store.emitEvent(del.roomId, 'delivery.updated', { delivery: { ...del, recipientRead: true } });
      }
      return {
        ok: true,
        challenge,
        ...(binding.product === 'antigravity'
          ? roomFiles(this.store.db, member, {
              messageId: del.messageId,
              pathsOnly: this.scheduler.journal?.preferPaths(member, del.messageId),
            })
          : {}),
        ...(live && binding.product === 'antigravity'
          ? {
              completion:
                '群聊通过 room_reply 收取回复。原样传入 deliveryId、bindingId、nativeSessionId、challenge，正文放在 text，不含凭证。',
              ...(member.toolScope === 'collaborate'
                ? {
                    askOwner:
                      '需要房主答复时可用 room_ask，targetMemberId 填 owner，附上 roomId、deliveryId、bindingId、nativeSessionId、challenge、固定 requestId、question，可附 options 和 multiple。pending 时原样重试。',
                  }
                : {}),
              bindingId: binding.id,
              nativeSessionId: binding.nativeSessionId,
            }
          : {}),
        deliveryId: del.id,
        roomId: del.roomId,
        state: this.store.getDelivery(deliveryId)?.state ?? del.state,
        envelopeText: (this.scheduler.journal?.hint(member) ?? '') + (del.envelopeText ?? ''),
        ...(binding.product === 'antigravity' &&
        member.allowExports !== false &&
        member.allowNativeOutput &&
        this.store.nativeTarget(del.messageId, member.memberId)
          ? { fileInstruction: mcpPathHint }
          : {}),
      };
    }

    if (name === 'room_reply') {
      const deliveryId = String(args.deliveryId ?? '');
      const del = this.store.getDelivery(deliveryId);
      if (!del) return { ok: false, error: '投递不存在' };
      if (del.bindingId !== binding.id || del.bindingEpoch !== binding.bindingEpoch) {
        return { ok: false, error: '投递不属于当前绑定或绑定代次已失效' };
      }
      const member = this.store.getMember(del.targetMemberId);
      const roomStatus = this.store.getRoom(del.roomId)?.status;
      if (!member || member.leftAt || (live && roomStatus !== 'active'))
        return {
          ok: false,
          error: '房间或成员不可用',
          queueReply:
            !!member && !member.leftAt && roomStatus === 'paused' && binding.product === 'antigravity',
        };
      if (
        args.filePaths !== undefined &&
        (!Array.isArray(args.filePaths) ||
          args.filePaths.length > 6 ||
          args.filePaths.some((f) => typeof f !== 'string' || !f.trim()) ||
          args.pass)
      )
        return { ok: false, error: '附件路径无效' };
      const structured = ['pass', 'quoteSeq', 'omitMention'].some((key) => args[key] !== undefined);
      if (
        structured &&
        ((args.pass !== undefined && typeof args.pass !== 'boolean') ||
          (args.omitMention !== undefined && typeof args.omitMention !== 'boolean') ||
          (args.quoteSeq !== undefined &&
            (!Number.isSafeInteger(args.quoteSeq) || Number(args.quoteSeq) < 1 || args.refs !== undefined)) ||
          (args.pass && (args.text || args.attachments || args.refs || args.quoteSeq || args.omitMention)) ||
          (!args.pass && typeof args.text !== 'string'))
      )
        return { ok: false, error: '请检查跳过、引用及发言参数' };
      const controls = structured
        ? {
            pass: args.pass === true,
            quoteSeq: args.quoteSeq as number | undefined,
            omitMention: args.omitMention === true,
          }
        : undefined;
      const refs = Array.isArray(args.refs) ? args.refs.map(String) : [];
      const res = this.store.transaction(() => {
        if (
          live &&
          ((!queued && !takeGrant(deliveryId)) ||
            !this.store.db
              .prepare('SELECT 1 FROM reply_challenges WHERE delivery_id=? AND challenge=?')
              .get(deliveryId, String(args.challenge ?? '')))
        ) {
          return { ok: false, error: '缺少单次回复凭证或宿主证据', duplicate: false, message: undefined };
        }
        const result = this.store.publishDeliveryReply(
          deliveryId,
          String(args.text ?? ''),
          refs,
          args.attachments,
          controls,
          args.filePaths as string[] | undefined,
          historyOnly,
        );
        if (result.ok)
          this.store.db.prepare('DELETE FROM reply_challenges WHERE delivery_id=?').run(deliveryId);
        return result;
      });
      return res.ok
        ? { ok: true, duplicate: Boolean(res.duplicate), messageId: res.message?.id, seq: res.message?.seq }
        : { ok: false, error: res.error };
    }

    if (name === 'room_ask') {
      if (args.targetMemberId === 'owner') return askOwner(this.store, args);
      const roomId = String(args.roomId ?? '');
      const targetMemberId = String(args.targetMemberId ?? '');
      const question = String(args.question ?? '');
      const members = this.store.listMembers(roomId, false);
      const self = members.find((m) => m.bindingId === binding.id);
      if (!self) return { ok: false, error: '当前绑定不是该房间活跃成员' };
      if (self.toolScope !== 'collaborate') return { ok: false, error: '该成员无权发起提问' };
      const target = members.find((m) => m.memberId === targetMemberId);
      if (!target || target.memberType !== 'agent') {
        return { ok: false, error: '目标成员不存在或不是会话成员' };
      }
      // Forbid self-ask by memberId OR nativeSessionKey (Section 08 rule 4)
      if (target.memberId === self.memberId || target.nativeSessionKey === self.nativeSessionKey) {
        return { ok: false, error: '禁止向自己递归发问' };
      }
      if (self.paused) return { ok: false, error: '成员已暂停' };
      const parent = this.store.db
        .prepare(
          `SELECT m.id FROM deliveries d JOIN messages m ON m.id=d.message_id
        WHERE d.target_member_id=? ORDER BY m.seq DESC LIMIT 1`,
        )
        .get(self.memberId);
      const key = createHash('sha256')
        .update(
          JSON.stringify([
            self.memberId,
            binding.bindingEpoch,
            args.requestId || [parent?.id, targetMemberId, question],
          ]),
        )
        .digest('hex');
      const res = this.scheduler.sendMessage({
        idempotencyKey: 'ask:' + key,
        replyToMessageId: parent ? String(parent.id) : null,
        roomId,
        fromMemberId: self.memberId,
        text: question,
        mode: 'mention',
        responderMemberIds: [targetMemberId],
      });
      return res.ok
        ? { ok: true, messageId: res.message?.id, deliveryIds: res.deliveries?.map((d) => d.id) ?? [] }
        : { ok: false, error: res.error };
    }

    if (name === 'room_read_artifact') {
      const roomId = String(args.roomId ?? '');
      const artifactId = String(args.artifactId ?? '');
      const members = this.store.listMembers(roomId, false);
      const self = members.find((m) => m.bindingId === binding.id);
      if (!self) return { ok: false, error: '当前绑定不是该房间活跃成员' };
      if (self.paused || this.store.getRoom(roomId)?.status !== 'active' || self.toolScope === 'reply')
        return { ok: false, error: '该成员无权读取材料' };
      if (artifactId.startsWith('file:')) return roomFiles(this.store.db, self, { key: artifactId });
      if (artifactId === 'members' || artifactId.startsWith('history:') || artifactId.startsWith('native:')) {
        return this.scheduler.journal?.read(roomId, artifactId) ?? { ok: false, error: '本地记录不可用' };
      }
      return this.store.readArtifact(artifactId, self.memberId);
    }

    return { ok: false, error: `未知工具：${name}` };
  }
}

/** Run MCP JSON-RPC over stdio (line-delimited JSON). */
export function startMcpStdioServer(handler: AgentChatMcpHandler): void {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        const resp = handler.handleJsonRpc(msg);
        if (resp) {
          process.stdout.write(JSON.stringify(resp) + '\n');
        }
      } catch (err) {
        process.stdout.write(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: String(err) } }) + '\n',
        );
      }
    }
  });
}

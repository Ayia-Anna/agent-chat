import { dispatchBlock, chargeDispatch } from './dispatch.ts';
import { reserveDelivery } from './repos/deliveries.ts';
import { attach, decodeFiles } from './attachments.ts';
import {
  expandTargets,
  chatTargets,
  mentions,
  modelKey,
  validTokens,
  parseMentions,
} from '@agent-chat/shared/targets';
import {
  containsPotentialInjection,
  type DeliveryRecord,
  type MessageRecord,
  type ProductId,
} from '@agent-chat/shared';
import type { RoomStore } from './store.ts';
import type { AdapterRegistry } from './adapters/registry.ts';
import type { ChatPolicy } from './store/rounds.ts';
import { uid, nowIso } from './store/shared.ts';
import type { DiscussionMode } from '@agent-chat/shared';
import type { EnvelopeBuilder } from './envelope-builder.ts';
export interface SendMessageRequest {
  deliveryMode?: 'queue' | 'steer';
  roomId: string;
  fromMemberId?: string;
  text: string;
  mode: DiscussionMode;
  responderMemberIds?: string[];
  visibleToMemberIds?: string[];
  replyToMessageId?: string | null;
  idempotencyKey?: string;
  /** Explicit human confirmation when forwarding cross-provider / high-privilege / flagged text */
  confirmedPreview?: boolean;
  attachments?: unknown;
  inlineFiles?: boolean;
  nativeOutput?: boolean;
  managerOrder?: boolean;
  followUp?: boolean;
  inline?: boolean;
  mentions?: import('@agent-chat/shared').MentionToken[];
}

export interface SendMessageResult {
  ok: boolean;
  error?: string;
  shortfall?: number;
  message?: MessageRecord;
  deliveries?: DeliveryRecord[];
  warnings?: string[];
}

export class MessageIntake {
  private readonly store: RoomStore;
  private readonly adapters: AdapterRegistry;
  private readonly envelopes: EnvelopeBuilder;
  constructor(store: RoomStore, adapters: AdapterRegistry, envelopes: EnvelopeBuilder) {
    this.store = store;
    this.adapters = adapters;
    this.envelopes = envelopes;
  }
  reserveMessage(req: SendMessageRequest): SendMessageResult & { dispatchDemo?: boolean } {
    if (!['post_only', 'mention', 'independent', 'roundtable', 'debate'].includes(req.mode)) {
      return { ok: false, error: '不支持的讨论模式' };
    }
    if (req.visibleToMemberIds?.length === 0) return { ok: false, error: '可见范围不能为空' };
    const files = decodeFiles(req.attachments);
    const text =
      (req.mentions && req.text.trim() ? req.text : req.text.trim()) || (files.length ? '[附件]' : '');
    if (!text) return { ok: false, error: '消息正文不能为空' };

    const room = this.store.getRoom(req.roomId);
    if (!room) return { ok: false, error: '讨论群不存在' };

    const activeMembers = this.store.listMembers(req.roomId, false);
    const owner = activeMembers.find((m) => m.memberType === 'human');
    if (!owner) return { ok: false, error: '房间缺少房主成员' };

    const sender = req.fromMemberId ? activeMembers.find((m) => m.memberId === req.fromMemberId) : owner;
    if (!sender) return { ok: false, error: '发送者不是当前活跃成员' };

    if (
      sender.paused ||
      this.store.getConnectorConfig(sender.product as ProductId, room.mode === 'demo')?.enabled === false
    ) {
      return { ok: false, error: '发送者已暂停或连接被停用' };
    }
    const activeIds = new Set(activeMembers.map((m) => m.memberId));
    if (req.visibleToMemberIds?.some((id) => !activeIds.has(id)))
      return { ok: false, error: '可见范围包含非本群成员' };

    // Validate visibility (replyTo original visibility takes precedence per Section 16 rule 4)
    let visibleTo =
      req.visibleToMemberIds && req.visibleToMemberIds.length > 0
        ? [...new Set([owner.memberId, sender.memberId, ...req.visibleToMemberIds])]
        : activeMembers.map((m) => m.memberId);

    if (req.replyToMessageId) {
      const ref = this.store.getMessage(req.replyToMessageId);
      if (!ref || ref.roomId !== room.id || !ref.visibleTo.includes(sender.memberId)) {
        return { ok: false, error: '引用不存在或发送者无权查看' };
      }
      visibleTo = visibleTo.filter((id) => ref.visibleTo.includes(id));
    }

    if (req.followUp) return { ok: false, error: '自动主持已移除，请直接在消息中描述讨论目标' };
    const tokens = req.inline ? (req.mentions ?? parseMentions(text, activeMembers)) : [];
    if (!validTokens(text, tokens, activeMembers)) return { ok: false, error: '点名已失效，请重新选择成员' };
    const responders = req.inline
      ? chatTargets(text, activeMembers, visibleTo, !req.nativeOutput && room.status === 'active', tokens)
      : req.mode === 'post_only'
        ? []
        : expandTargets(activeMembers, req.responderMemberIds ?? []);
    if (
      req.inline &&
      JSON.stringify(responders.map((m) => m.memberId)) !== JSON.stringify(req.responderMemberIds ?? [])
    )
      return { ok: false, error: '点名或管理员已变化，请检查正文再发送' };
    // A single shared conversation. Reserve the invited seats once and build
    // each prompt after its predecessor commits, without a scripted follow-up.
    const sequential =
      req.inline &&
      req.deliveryMode !== 'steer' &&
      !req.nativeOutput &&
      responders.length > 1 &&
      room.mode === 'live';
    const mode = req.inline
      ? sequential
        ? 'roundtable'
        : responders.length
          ? 'mention'
          : 'post_only'
      : req.mode;
    const policy: ChatPolicy = { inline: !!req.inline, relay: false, models: {} };
    if (sequential)
      for (const m of responders) policy.models[m.memberId] = { key: modelKey(m), standing: false };
    if (req.inline && req.nativeOutput && !responders.length)
      return { ok: false, error: '生成文件和图片需要明确 @ 成员' };
    if (
      req.managerOrder &&
      (!sender.isManager ||
        sender.toolScope !== 'collaborate' ||
        responders.some(
          (m) =>
            m.memberId === sender.memberId || m.nativeSessionKey === sender.nativeSessionKey || m.canWrite,
        ))
    )
      return { ok: false, error: '管理员不能给自己或高权限会话派单' };
    if (
      req.nativeOutput &&
      (sender.memberId !== owner.memberId ||
        room.mode !== 'live' ||
        !responders.length ||
        responders.some((m) => !m.allowNativeOutput))
    )
      return { ok: false, error: '请由房主点名已允许原生生成文件和图片的成员' };
    if (req.idempotencyKey) {
      const existing = this.store.db
        .prepare(
          `
        SELECT m.id, r.mode FROM messages m JOIN rounds r ON r.id=m.round_id
        WHERE m.room_id=? AND m.idempotency_key=?
      `,
        )
        .get(req.roomId, req.idempotencyKey);
      if (existing) {
        const message = this.store.getMessage(String(existing.id))!;
        const previous = this.store.db
          .prepare('SELECT name,size,sha256 FROM message_files WHERE message_id=? ORDER BY rowid')
          .all(message.id);
        const same =
          !!req.nativeOutput ===
            !!this.store.db.prepare('SELECT 1 FROM native_requests WHERE message_id=?').get(message.id) &&
          (!!req.inlineFiles && !!files.length) ===
            !!this.store.db.prepare('SELECT 1 FROM inline_files WHERE message_id=?').get(message.id) &&
          previous.length === files.length &&
          files.every(
            (f, i) =>
              previous[i].name === f.name &&
              previous[i].size === f.bytes.length &&
              previous[i].sha256 === f.sha256,
          ) &&
          message.fromMemberId === sender.memberId &&
          message.text === text &&
          existing.mode === mode &&
          message.replyToMessageId === (req.replyToMessageId ?? null) &&
          message.responders.length === responders.length &&
          responders.every((m, i) => message.responders[i] === m.memberId) &&
          visibleTo.length === message.visibleTo.length &&
          visibleTo.every((id) => message.visibleTo.includes(id));
        if (!same) return { ok: false, error: '幂等键已用于不同内容或收件人' };
        return { ok: true, message, deliveries: message.deliveries ?? [] };
      }
    }
    if (mode !== 'post_only' && room.status === 'paused') {
      return { ok: false, error: '当前讨论群已暂停，请先恢复后再点名发言' };
    }
    if (mode !== 'post_only' && room.status === 'stopped') {
      return { ok: false, error: '当前轮次已停止，请开启新轮次后再发送' };
    }

    if (
      mode !== 'post_only' &&
      req.responderMemberIds?.some(
        (id) =>
          id !== '__all__' && !responders.some((m) => id === m.memberId || id === 'product:' + m.product),
      )
    ) {
      return { ok: false, error: '点名中包含失效成员或空产品组，请重新选择' };
    }
    // Filter / validate responders
    if (mode !== 'post_only' && responders.length === 0) {
      return { ok: false, error: '请在正文中 @ 需要回答的成员' };
    }
    if (mode === 'debate' && responders.length !== 2) {
      return { ok: false, error: '两人讨论模式必须严格选择 2 位不同会话成员' };
    }

    // Ensure responders are inside visibleTo and not paused / disabled
    for (const r of responders) {
      if (!visibleTo.includes(r.memberId)) {
        return { ok: false, error: `成员「${r.displayName}」不在本条消息的可见范围内` };
      }
      const binding = r.bindingId && this.store.getBinding(r.bindingId);
      if (binding && !binding.isDemo && !this.adapters.supports(binding.product)) {
        return { ok: false, error: '该产品尚无真实投递适配器' };
      }
      if (!binding || binding.status !== 'active' || binding.isDemo !== (room.mode === 'demo')) {
        return { ok: false, error: '会话绑定已失效或工作区不匹配' };
      }
      if (r.paused) {
        return { ok: false, error: `成员「${r.displayName}」已暂停，无法派单` };
      }
      if (r.onlineState === 'offline') {
        return { ok: false, error: `成员「${r.displayName}」当前离线` };
      }
      const cfg = this.store.getConnectorConfig(r.product as ProductId, room.mode === 'demo');
      if (cfg && !cfg.enabled) {
        return { ok: false, error: `成员「${r.displayName}」所属产品（${r.product}）已在设置中停用` };
      }
    }

    // Budget pre-check (Section 02 & 08: never silently skip members!)
    const requiredSlots = responders.length;
    const managed = sender.memberType === 'agent' && sender.isManager;
    const blocked = managed && dispatchBlock(this.store, room.id, responders);
    if (blocked) return { ok: false, error: blocked };

    if (requiredSlots > room.budgetRemaining) {
      const shortfall = requiredSlots - room.budgetRemaining;
      return {
        ok: false,
        shortfall,
        error:
          requiredSlots > room.budgetTotal
            ? `本次需要 ${requiredSlots} 次，超过本群 ${room.budgetTotal} 次的发言上限。请调高上限或减少点名。`
            : `剩余发言额度不足：本次需要 ${requiredSlots} 次，当前仅剩 ${room.budgetRemaining} 次（还差 ${shortfall} 次）。请先补充额度或减少接收者。`,
      };
    }

    const warnings: string[] = [];
    if (
      containsPotentialInjection(text) ||
      (req.replyToMessageId &&
        containsPotentialInjection(this.store.getMessage(req.replyToMessageId)?.text ?? ''))
    ) {
      warnings.push('检测到疑似指令注入或越权语句，已自动封装为不可信讨论数据，不会触发任何自动审批。');
    }

    if (
      room.mode === 'live' &&
      responders.length &&
      !(req.inline && sender.memberId === owner.memberId) &&
      !req.confirmedPreview &&
      (warnings.length ||
        responders.some(
          (r) =>
            r.canWrite ||
            (sender.memberType === 'agent' &&
              !req.managerOrder &&
              sender.product !== r.product &&
              !(r.product === 'antigravity' && sender.toolScope === 'collaborate')),
        ))
    ) {
      return { ok: false, error: '需由房主在工作台核对范围后确认发送' };
    }

    if (req.nativeOutput && warnings.length)
      return { ok: false, error: '消息或引用含疑似越权指令，无法启用原生生成' };
    // Only a direct owner invitation can offer generation. Relays and implicit
    // manager turns must not inherit the capability from another participant.
    const nativeTargets = new Set<string>();
    if (room.mode === 'live' && sender.memberId === owner.memberId && !warnings.length) {
      const direct = req.nativeOutput
        ? responders
        : req.inline
          ? mentions(text, activeMembers, tokens, visibleTo)
          : [];
      for (const seat of direct) if (seat.allowNativeOutput) nativeTargets.add(seat.memberId);
    }
    const ts = nowIso();
    const isDemo = room.mode === 'demo';

    // Write-ahead transaction: message + budget deduction + topic/round + deliveries
    const nextSeq = this.store.getLatestSeq(req.roomId) + 1;
    const msgId = uid('msg');
    const elapsed = topicExpired(this.store, room.activeTopicId);
    if (elapsed && sender.memberType !== 'human') return { ok: false, error: '主题已到期，请由房主重新发起' };
    const topicId = (!elapsed && room.activeTopicId) || uid('topic');
    const roundId = uid('round');

    if (elapsed || !room.activeTopicId) {
      this.store.db
        .prepare(
          `INSERT INTO topics (id, room_id, title, mode, status, budget_reserved, schedule_epoch, deadline_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', ?, 1, ?, ?, ?)`,
        )
        .run(
          topicId,
          req.roomId,
          text.slice(0, 48),
          mode,
          requiredSlots,
          null, // A topic can span multiple turns and long-running background tasks.
          ts,
          ts,
        );
      this.store.db.prepare('UPDATE rooms SET active_topic_id = ? WHERE id = ?').run(topicId, req.roomId);
    }

    const topicRow = this.store.db.prepare('SELECT schedule_epoch FROM topics WHERE id = ?').get(topicId) as {
      schedule_epoch: number;
    };
    const scheduleEpoch = Number(topicRow?.schedule_epoch ?? 1);

    const roundCountRow = this.store.db
      .prepare('SELECT COUNT(*) AS c FROM rounds WHERE topic_id = ?')
      .get(topicId) as { c: number };
    this.store.db
      .prepare(
        `INSERT INTO rounds (id, room_id, topic_id, round_index, mode, snapshot_seq, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(roundId, req.roomId, topicId, Number(roundCountRow.c) + 1, mode, nextSeq, ts, ts);

    const references = req.replyToMessageId ? [req.replyToMessageId] : [];
    this.store.db
      .prepare(
        `INSERT INTO messages (
          id, room_id, seq, topic_id, round_id, from_member_id, from_display_name,
          from_product, from_avatar_color, visible_to_json, responders_json,
          reply_to_message_id, kind, text, references_json, source_delivery_id, idempotency_key, created_at, audience, mentions_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      )
      .run(
        msgId,
        req.roomId,
        nextSeq,
        topicId,
        roundId,
        sender.memberId,
        sender.displayName,
        sender.product,
        sender.avatarColor,
        JSON.stringify(visibleTo),
        JSON.stringify(responders.map((r) => r.memberId)),
        req.replyToMessageId ?? null,
        mode === 'post_only' ? 'message' : 'question',
        text,
        JSON.stringify(references),
        req.idempotencyKey ?? null,
        ts,
        req.inline ? (visibleTo.length === activeMembers.length ? 'all' : 'restricted') : null,
        JSON.stringify(tokens.map(({ start, label, memberId }) => ({ start, label, memberId }))),
      );
    const manager = responders.find((m) => m.isManager && m.toolScope === 'collaborate');
    if (manager && !req.inline && sender.memberType === 'human' && !req.nativeOutput && !warnings.length) {
      this.store.db.prepare('INSERT INTO manager_requests VALUES (?,?)').run(msgId, manager.memberId);
    }
    if (req.inline) {
      if (manager && !mentions(text, activeMembers, tokens, visibleTo).includes(manager))
        policy.observer = manager.memberId;
      policy.relay = !req.nativeOutput && !warnings.length;
      this.store.savePolicy(roundId, policy);
    }
    attach(this.store.db, msgId, files);
    if (req.inlineFiles && files.length)
      this.store.db.prepare('INSERT INTO inline_files VALUES (?)').run(msgId);
    if (req.nativeOutput) this.store.db.prepare('INSERT INTO native_requests VALUES (?)').run(msgId);
    for (const memberId of nativeTargets)
      this.store.db.prepare('INSERT INTO native_targets VALUES (?,?)').run(msgId, memberId);
    if (managed) chargeDispatch(this.store, room.id, responders);
    // Deduct reserved slots atomically
    if (requiredSlots > 0) {
      this.store.db
        .prepare('UPDATE rooms SET budget_remaining = budget_remaining - ?, updated_at = ? WHERE id = ?')
        .run(requiredSlots, ts, req.roomId);
    }

    const deliveries: DeliveryRecord[] = [];

    // For debate/roundtable, only first responder is initially dispatched; others wait in sequence.
    // For independent/mention, all selected responders get deliveries in this round.
    const prompt = files.length ? text + '\n附件清单：' + files.map((f) => f.name).join('、') : text;
    const initialTargets = mode === 'debate' || mode === 'roundtable' ? [responders[0]] : responders;

    for (let i = 0; i < responders.length; i++) {
      this.store.db
        .prepare('INSERT INTO round_members (round_id, member_id, order_index, status) VALUES (?, ?, ?, ?)')
        .run(roundId, responders[i].memberId, i, 'reserved');
    }

    for (const target of initialTargets) {
      const binding = target.bindingId ? this.store.getBinding(target.bindingId) : null;
      if (!binding) throw new Error('Validated binding disappeared during reservation');
      const delId = uid('del');

      const env = this.envelopes.build({
        roomName: room.name,
        deliveryId: delId,
        target,
        ownerId: owner.memberId,
        promptAuthor: sender.displayName,
        promptText: prompt,
        roomId: req.roomId,
        audience: visibleTo,
        before: nextSeq,
        quote: req.replyToMessageId,
        roundId,
        native: nativeTargets.has(target.memberId),
        initial: true,
        prefix: this.envelopes.managerGuide(msgId, target, visibleTo),
        steer: req.deliveryMode === 'steer',
      });
      deliveries.push(
        reserveDelivery(this.store, {
          id: delId,
          messageId: msgId,
          roundId,
          target,
          binding,
          scheduleEpoch,
          envelope: env,
        }),
      );
      if (!isDemo && !req.fromMemberId && req.deliveryMode === 'steer') {
        // A merged reply is visible to the original audience. A narrower
        // correction must remain a separate turn, even on the same binding.
        this.store.db
          .prepare(
            `INSERT INTO delivery_supplements(delivery_id,parent_id,supplement_text)
          SELECT ?,p.id,? FROM deliveries p JOIN messages original ON original.id=p.message_id
          WHERE p.room_id=? AND p.binding_id=? AND p.binding_epoch=? AND p.target_member_id=?
            AND p.id<>? AND p.state IN ('submitting','running','accepted')
            AND NOT EXISTS(SELECT 1 FROM json_each(original.visible_to_json)
              WHERE value NOT IN (SELECT value FROM json_each(?)))
            AND NOT EXISTS(SELECT 1 FROM delivery_supplements s WHERE s.delivery_id=p.id AND p.native_request_id IS NULL)
          ORDER BY p.rowid DESC LIMIT 1`,
          )
          .run(
            delId,
            files.length ? null : (env.supplementText ?? null),
            req.roomId,
            binding.id,
            binding.bindingEpoch,
            target.memberId,
            delId,
            JSON.stringify(visibleTo),
          );
      }
    }

    const message = this.store.getMessage(msgId)!;
    this.store.emitEvent(req.roomId, 'message.created', { message });
    this.store.emitEvent(req.roomId, 'room.updated', { room: this.store.getRoom(req.roomId)! });
    return { ok: true, message, deliveries, dispatchDemo: isDemo, warnings };
  }
}

export function topicExpired(store: RoomStore, topicId?: string | null) {
  const t = store.db.prepare('SELECT deadline_at FROM topics WHERE id=?').get(topicId ?? null);
  return !!t?.deadline_at && String(t.deadline_at) <= nowIso();
}

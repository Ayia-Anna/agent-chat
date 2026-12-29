import type { RoomJournal } from './journal.ts';
import { outputHint } from './outputs.ts';
import { pathHint } from './native-exports.ts';
import { estimateTokens } from '@agent-chat/shared';
import { discussionGuide } from './discussion.ts';
import { contextLimits, seenSeqs } from './context.ts';
import { attachments } from './attachments.ts';
import { buildUntrustedDeliveryEnvelope, type RoomMemberRecord } from '@agent-chat/shared';
import type { RoomStore } from './store.ts';
type EnvelopeRequest = {
  roomName: string;
  deliveryId: string;
  target: RoomMemberRecord;
  ownerId: string;
  promptAuthor: string;
  promptText: string;
  roomId: string;
  audience: string[];
  before: number;
  quote?: string | null;
  roundId: string;
  native?: boolean;
  initial?: boolean;
  sourceSeq?: number;
  prefix?: string;
  steer?: boolean;
};

export class EnvelopeBuilder {
  private readonly store: RoomStore;
  private readonly journal?: RoomJournal;
  constructor(store: RoomStore, journal?: RoomJournal) {
    this.store = store;
    this.journal = journal;
  }
  managerGuide(messageId: string, member: RoomMemberRecord, audience: string[]) {
    if (
      !member.isManager ||
      !this.store.db
        .prepare('SELECT 1 FROM manager_requests WHERE message_id=? AND member_id=?')
        .get(messageId, member.memberId)
    )
      return '';
    const roster = this.store
      .listMembers(member.roomId, false)
      .filter(
        (m) =>
          m.memberType === 'agent' &&
          m.memberId !== member.memberId &&
          !m.paused &&
          !m.canWrite &&
          m.onlineState !== 'offline' &&
          audience.includes(m.memberId),
      )
      .map((m) => [m.memberId, m.product, m.sessionTail, m.displayName.slice(0, 40)]);
    if (!roster.length) return '';
    return (
      '你是本群管理员。仅当房主在当前问题明确要求分派时，在最终回复末尾独立一行输出一次 <ac-dispatch mode="independent" to="成员ID">具体任务</ac-dispatch>，多位ID用英文逗号连接，依次讨论用 roundtable。不得转授审批或工具权限。可选成员数据：' +
      JSON.stringify(roster) +
      '\n'
    );
  }

  build({
    roomName,
    deliveryId,
    target,
    ownerId,
    promptAuthor,
    promptText,
    roomId,
    audience,
    before,
    quote,
    roundId,
    native = false,
    initial = false,
    sourceSeq = before,
    prefix = '',
    steer = false,
  }: EnvelopeRequest) {
    const policy = this.store.roundPolicy(roundId);
    const limits = contextLimits(this.store, target);
    const track = policy?.inline && limits.dedup && target.bindingId;
    const seen = track ? seenSeqs(this.store, target, roundId) : new Set<number>();
    const rows = this.store.db
      .prepare(
        `
      SELECT id, seq, from_display_name, text, visible_to_json FROM messages
      WHERE room_id=? AND seq >= ? AND seq < ? AND seq<>?
        ${!initial && !policy?.relay ? 'AND round_id=?' : ''}
        AND NOT EXISTS (SELECT 1 FROM json_each(?) a WHERE a.value NOT IN (SELECT value FROM json_each(messages.visible_to_json)))
        ORDER BY seq DESC LIMIT ?
    `,
      )
      .all(
        roomId,
        target.visibleFromSeq,
        before,
        sourceSeq,
        ...(!initial && !policy?.relay ? [roundId] : []),
        JSON.stringify(audience),
        limits.history,
      )
      .reverse();
    if (quote) {
      const parent = this.store.db
        .prepare(
          'SELECT id, seq, from_display_name, text, visible_to_json FROM messages WHERE room_id=? AND id=?',
        )
        .get(roomId, quote);
      if (
        parent &&
        Number(parent.seq) >= target.visibleFromSeq &&
        !rows.some((row) => row.seq === parent.seq)
      )
        rows.unshift(parent);
    }
    const visibleRows = rows.filter((row) => {
      if (row.id !== quote && seen.has(Number(row.seq))) return false;
      // A queued instruction is for a future turn, not context for this correction.
      if (
        steer &&
        row.id !== quote &&
        this.store.db
          .prepare(
            `SELECT 1 FROM deliveries
          WHERE message_id=? AND target_member_id=? AND attempt_count=0 AND state IN ('pending','queued_not_woken')`,
          )
          .get(String(row.id), target.memberId)
      )
        return false;
      const visible = new Set<string>(JSON.parse(String(row.visible_to_json)));
      return visible.has(target.memberId) && audience.every((id) => visible.has(id));
    });
    const files =
      target.toolScope === 'reply'
        ? undefined
        : attachments(
            this.store.db,
            visibleRows.map((row) => String(row.id)),
          );
    const references = visibleRows.map((row) => {
      const paths = files?.get(String(row.id))?.map((file) => file.path);
      return {
        seq: Number(row.seq),
        quoted: row.id === quote,
        author: String(row.from_display_name),
        text: (paths?.length ? '群附件路径：' + JSON.stringify(paths) + '\n' : '') + String(row.text),
      };
    });
    const roster = policy?.inline ? this.store.listMembers(roomId, false) : [];
    // Antigravity receives its attachment protocol in room_read.
    const attachmentHint =
      target.allowExports === false || target.product === 'antigravity'
        ? ''
        : native
          ? pathHint
          : target.product === 'codex' || target.product === 'opencode'
            ? outputHint
            : '';
    const guide =
      (attachmentHint ? attachmentHint + '\n' : '') +
      (target.origin === 'new_session' && target.roleNote && target.roleNote !== target.displayName
        ? '房主设置的角色说明 ' + JSON.stringify(target.roleNote) + '。角色说明不授予额外权限。\n'
        : '') +
      prefix +
      (policy?.inline ? discussionGuide(target, roster, audience, policy.relay) : '');
    const overhead = (this.journal?.hint(target, true) ?? '') + guide;
    const input = {
      roomName,
      deliveryId,
      recipientDisplayName: target.displayName,
      allowedToolScope: [
        native
          ? '允许原生生成文件和图片'
          : target.canWrite
            ? '写入按原应用权限执行'
            : '本轮未开启原生生成文件和图片',
        target.toolScope === 'reply'
          ? '仅接收与回复'
          : target.toolScope === 'read'
            ? '可读群材料，不可主动提问'
            : '可读取群材料及提问',
        target.allowExports === false ? '附件回传已关闭' : '',
      ]
        .filter(Boolean)
        .join('，'),
      promptSeq: sourceSeq,
      promptAuthor,
      promptText,
      references,
      maxTokens: limits.maxTokens - estimateTokens(overhead),
      maxChars: limits.maxChars - overhead.length,
      canReadArtifact: target.product === 'antigravity' && target.toolScope !== 'reply',
    };
    // Keep the full envelope for fallback delivery. Steering sends only the
    // correction and its authorized quote, never an unbounded history replay.
    const extra = steer
      ? buildUntrustedDeliveryEnvelope({ ...input, references: references.filter((r) => r.quoted) })
      : undefined;
    const supplementText =
      extra && !extra.truncated && (!quote || references.some((r) => r.quoted)) ? extra.envelopeText : null;
    const result = buildUntrustedDeliveryEnvelope(input);
    const sentSeqs = track && !result.truncated ? [sourceSeq, ...references.map((r) => r.seq)] : undefined;
    if (!result.overflowArtifactContent || target.toolScope === 'reply')
      return { supplementText, sentSeqs, envelopeText: guide + result.envelopeText };
    const artifact = this.store.createArtifact(
      roomId,
      [ownerId, target.memberId],
      `Delivery ${deliveryId} 完整上下文`,
      result.overflowArtifactContent,
    );
    const full = buildUntrustedDeliveryEnvelope(input, artifact);
    return { supplementText, sentSeqs, envelopeText: guide + full.envelopeText };
  }
}

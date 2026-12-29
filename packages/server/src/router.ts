import { dispatchBlock, chargeDispatch } from './dispatch.ts';
import { reserveDelivery } from './repos/deliveries.ts';
import { repeatsAnswer } from './repetition.ts';
import { mentions, modelKey } from '@agent-chat/shared/targets';
import { containsPotentialInjection, type DeliveryRecord, type MessageRecord } from '@agent-chat/shared';
import type { RoomStore } from './store.ts';
import { uid, nowIso } from './store/shared.ts';
import { topicExpired } from './message-intake.ts';
import type { EnvelopeBuilder } from './envelope-builder.ts';
type Schedule = (delivery: DeliveryRecord, message: MessageRecord, demo: boolean) => void;

// Route both legacy manager dispatches and inline mentions through the same
// transactional reservation, budget and delivery machinery.
export class RoomRouter {
  private readonly store: RoomStore;
  private readonly schedule: Schedule;
  private readonly envelopes: EnvelopeBuilder;
  constructor(store: RoomStore, envelopes: EnvelopeBuilder, schedule: Schedule) {
    this.store = store;
    this.envelopes = envelopes;
    this.schedule = schedule;
  }
  // Other invitees may finish by passing. Give the manager the last public
  // answer when its own batch settles, never a synthetic user message.
  finishManagerBatch(d: DeliveryRecord) {
    const policy = this.store.roundPolicy(d.roundId);
    if (!policy?.relay || policy.summaryCatchup) return;
    const latest = this.store.db
      .prepare(
        `SELECT m.id FROM messages m JOIN deliveries d ON d.id=m.source_delivery_id
      WHERE d.round_id=? ORDER BY m.seq DESC LIMIT 1`,
      )
      .get(d.roundId);
    const answer = latest && this.store.getMessage(String(latest.id));
    if (answer) {
      this.routeMentions(answer, true);
      return;
    }
    const request = this.store.getMessage(d.messageId);
    if (!request?.sourceDeliveryId || request.fromMemberId === d.targetMemberId) return;
    const results = this.store.db
      .prepare('SELECT state,reason_code FROM deliveries WHERE round_id=?')
      .all(d.roundId);
    if (
      !results.every(
        (r) =>
          r.state === 'failed' ||
          (r.state === 'cancelled' && ['passed', 'owner_closed'].includes(String(r.reason_code))),
      )
    )
      return;
    const failed = results.filter((r) => r.state === 'failed').length;
    this.routeMentions(request, true, `本批无人回复。${failed} 次投递失败，其余成员未发言。`);
  }

  routeMentions(answer: MessageRecord, observerOnly = false, summary?: string) {
    const policy = answer.roundId && this.store.roundPolicy(answer.roundId);
    if (!policy || !policy.relay || containsPotentialInjection(answer.text)) return;
    const db = this.store.db;
    const pending = this.store.transaction(() => {
      const sender = this.store.getMember(answer.fromMemberId);
      const room = this.store.getRoom(answer.roomId);
      if (
        !sender ||
        sender.leftAt ||
        sender.paused ||
        room?.status !== 'active' ||
        topicExpired(this.store, answer.topicId)
      )
        return [];
      const roster = this.store.listMembers(room.id, false);
      const owner = roster.find((m) => m.memberType === 'human')!;
      const source = this.store.getDelivery(answer.sourceDeliveryId!)!;
      const next: DeliveryRecord[] = [];
      const explicit =
        sender.toolScope === 'collaborate'
          ? mentions(answer.text, roster, answer.mentions, answer.visibleTo)
          : [];
      const targets = observerOnly ? [] : [...explicit];
      const manager = roster.find(
        (m) =>
          m.isManager &&
          m.toolScope === 'collaborate' &&
          m.memberId !== sender.memberId &&
          answer.visibleTo.includes(m.memberId),
      );
      let observer: string | undefined;
      if (summary) {
        if (!sender.isManager || sender.toolScope !== 'collaborate') return [];
        observer = sender.memberId;
        targets.push(sender);
      } else if (manager) {
        const parent = this.store.getMessage(source.messageId);
        const managerBatch = parent?.fromMemberId === manager.memberId;
        // An explicit invitation from an earlier reply already schedules the
        // manager after the batch. Its refreshed context includes all answers.
        const waiting =
          managerBatch &&
          db
            .prepare(
              `SELECT 1 FROM deliveries WHERE round_id=?
          AND state NOT IN ('published','cancelled','failed') LIMIT 1`,
            )
            .get(source.roundId);
        const invited =
          managerBatch &&
          db
            .prepare(
              `SELECT 1 FROM deliveries original
          JOIN messages reply ON reply.source_delivery_id=original.id
          JOIN deliveries followup ON followup.message_id=reply.id
          WHERE original.round_id=? AND followup.target_member_id=? LIMIT 1`,
            )
            .get(source.roundId, manager.memberId);
        if (invited && targets.includes(manager)) targets.splice(targets.indexOf(manager), 1);
        if (!waiting && !invited && !explicit.includes(manager) && (!observerOnly || managerBatch)) {
          observer = manager.memberId;
          targets.push(manager);
        }
      }
      const round = uid('round');
      const planned: string[] = [];
      for (const m of targets) {
        if (
          (observerOnly && answer.responders.includes(m.memberId)) ||
          db
            .prepare('SELECT 1 FROM deliveries WHERE message_id=? AND target_member_id=?')
            .get(answer.id, m.memberId)
        )
          continue;
        // A later invitee already sees this reply in their pending turn.
        if (
          db
            .prepare(
              `SELECT 1 FROM round_members later JOIN round_members earlier ON earlier.round_id=later.round_id
          JOIN rounds r ON r.id=later.round_id WHERE r.mode='roundtable' AND r.id=? AND earlier.member_id=?
          AND later.member_id=? AND later.order_index>earlier.order_index AND later.status<>'released'`,
            )
            .get(answer.roundId, sender.memberId, m.memberId)
        )
          continue;
        if (
          !answer.visibleTo.includes(m.memberId) ||
          (!summary && m.memberId === sender.memberId) ||
          m.paused ||
          m.leftAt ||
          m.canWrite ||
          m.onlineState === 'offline' ||
          !m.bindingId
        )
          continue;
        const b = this.store.getBinding(m.bindingId);
        if (
          !b ||
          b.status !== 'active' ||
          (!summary && b.nativeSessionKey === sender.nativeSessionKey) ||
          this.store.getConnectorConfig(b.product, b.isDemo)?.enabled === false
        )
          continue;
        const managed = sender.isManager && m.memberId !== sender.memberId;
        const available =
          !(managed && dispatchBlock(this.store, room.id, [m])) &&
          !!db
            .prepare('UPDATE rooms SET budget_remaining=budget_remaining-1 WHERE id=? AND budget_remaining>0')
            .run(room.id).changes;
        if (!available && !explicit.includes(m)) continue;
        if (!planned.length) {
          const stamp = nowIso();
          db.prepare(
            `INSERT INTO rounds(id,room_id,topic_id,round_index,mode,snapshot_seq,status,created_at,updated_at)
            SELECT ?,?,?,COALESCE(MAX(round_index),0)+1,'mention',?,'active',?,? FROM rounds WHERE topic_id=?`,
          ).run(round, room.id, answer.topicId, answer.seq, stamp, stamp, answer.topicId);
          this.store.savePolicy(round, { ...policy, observer, summaryCatchup: !!summary });
        }
        db.prepare('INSERT INTO round_members(round_id,member_id,order_index,status) VALUES (?,?,?,?)').run(
          round,
          m.memberId,
          planned.length,
          available ? 'reserved' : 'budget_exhausted',
        );
        planned.push(m.memberId);
        if (!available) continue;
        if (managed) chargeDispatch(this.store, room.id, [m]);
        const id = uid('del');
        const env = this.envelopes.build({
          roomName: room.name,
          deliveryId: id,
          target: m,
          ownerId: owner.memberId,
          promptAuthor: answer.fromDisplayName,
          promptText: answer.text,
          roomId: room.id,
          audience: answer.visibleTo,
          before: answer.seq,
          quote: answer.replyToMessageId,
          roundId: round,
          initial: true,
          prefix: summary ? summary + '\n' : '',
        });
        next.push(
          reserveDelivery(this.store, {
            id,
            messageId: answer.id,
            roundId: round,
            target: m,
            binding: b,
            scheduleEpoch: source.scheduleEpoch,
            envelope: env,
          }),
        );
        if (summary)
          db.prepare('INSERT INTO delivery_prompts(delivery_id,prefix) VALUES (?,?)').run(id, summary + '\n');
      }
      if (planned.length) {
        db.prepare('UPDATE messages SET responders_json=? WHERE id=?').run(
          JSON.stringify([...new Set([...answer.responders, ...planned])]),
          answer.id,
        );
        this.store.emitEvent(room.id, 'room.updated', { room: this.store.getRoom(room.id)! });
      }
      return next;
    });
    for (const d of pending) this.schedule(d, answer, this.store.getRoom(answer.roomId)?.mode === 'demo');
  }

  advanceRound(previousId: string): void {
    const next = this.store.transaction(() => {
      const prev = this.store.getDelivery(previousId);
      if (!prev) return;
      const skip =
        this.store.roundPolicy(prev.roundId)?.inline &&
        (prev.state === 'failed' || (prev.state === 'cancelled' && prev.reasonCode === 'owner_closed'));
      if (
        !skip &&
        prev.state !== 'published' &&
        !(
          prev.state === 'cancelled' &&
          (prev.reasonCode === 'permission_revoked' || prev.reasonCode === 'passed')
        )
      )
        return;
      if (this.store.roundRevoked(prev.roundId)) return;
      const room = this.store.getRoom(prev.roomId);
      if (!room || room.status !== 'active') return;
      const source = this.store.getMessage(prev.messageId);
      if (
        !this.store.db
          .prepare(
            'SELECT 1 FROM rounds r JOIN topics t ON t.id=r.topic_id WHERE r.id=? AND t.schedule_epoch=?',
          )
          .get(prev.roundId, prev.scheduleEpoch)
      )
        return;
      if (!source || topicExpired(this.store, source.topicId)) return;
      const answers = this.store.db
        .prepare(
          'SELECT text FROM messages WHERE round_id=? AND source_delivery_id IS NOT NULL ORDER BY seq DESC LIMIT 2',
        )
        .all(prev.roundId);
      if (
        !this.store.roundPolicy(prev.roundId)?.inline &&
        answers.length === 2 &&
        repeatsAnswer(String(answers[0].text), String(answers[1].text))
      ) {
        if (
          this.store.db
            .prepare("UPDATE rounds SET status='repeated' WHERE id=? AND status<>'repeated'")
            .run(prev.roundId).changes
        ) {
          this.store.releaseUnsent(room.id, { roundId: prev.roundId });
        }
        return;
      }
      const row = this.store.db
        .prepare(
          `
        SELECT n.member_id FROM rounds r JOIN topics t ON r.topic_id=t.id
        JOIN round_members p ON p.round_id=r.id
        JOIN round_members n ON n.round_id=r.id AND n.order_index=(SELECT MIN(next.order_index)
          FROM round_members AS next WHERE next.round_id=r.id AND next.order_index>p.order_index AND next.status<>'released')
        WHERE r.id=? AND p.member_id=? AND r.mode IN ('roundtable','debate')
          AND t.schedule_epoch=? AND NOT EXISTS (
            SELECT 1 FROM deliveries WHERE round_id=r.id AND target_member_id=n.member_id)
      `,
        )
        .get(prev.roundId, prev.targetMemberId, prev.scheduleEpoch);
      if (!row) return;
      const target = this.store.getMember(String(row.member_id));
      if (!target?.bindingId || target.leftAt || target.paused) return;
      const expected = this.store.roundPolicy(prev.roundId)?.models?.[target.memberId];
      if (expected && expected.key !== modelKey(target)) {
        this.store.releaseUnsent(room.id, { roundId: prev.roundId });
        return;
      }
      const binding = this.store.getBinding(target.bindingId);
      const msg = this.store.getMessage(prev.messageId);
      const owner = this.store.listMembers(room.id).find((m) => m.memberType === 'human');
      if (!binding || !msg || !owner || !msg.visibleTo.includes(target.memberId)) return;
      const id = uid('del');
      const env = this.envelopes.build({
        roomName: room.name,
        deliveryId: id,
        target,
        ownerId: owner.memberId,
        promptAuthor: msg.fromDisplayName,
        promptText:
          msg.text +
          (msg.attachments?.length ? '\n附件清单：' + msg.attachments.map((f) => f.name).join('、') : ''),
        roomId: room.id,
        audience: msg.visibleTo,
        before: this.store.getLatestSeq(room.id) + 1,
        quote: msg.replyToMessageId,
        roundId: prev.roundId,
        native: this.store.nativeTarget(msg.id, target.memberId),
        sourceSeq: msg.seq,
        prefix: this.envelopes.managerGuide(msg.id, target, msg.visibleTo),
      });
      const del = reserveDelivery(this.store, {
        id,
        messageId: msg.id,
        roundId: prev.roundId,
        target,
        binding,
        scheduleEpoch: prev.scheduleEpoch,
        envelope: env,
      });
      return { del, msg, demo: room.mode === 'demo' };
    });
    if (next) this.schedule(next.del, next.msg, next.demo);
  }
}

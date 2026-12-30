import { holdClosedTurn, pollClosedTurns } from './closed-turns.ts';
import { TurnSupervisor } from './turn-supervisor.ts';
import { waitForSession, claimSessionWaiters } from './repos/session-queue.ts';
import { executionPolicy } from './adapters/execution.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { startTurn, turnControls } from './turn-jobs.ts';
import type { SubmitDeliveryInput } from './adapters/types.ts';
import { timer } from './diagnostics.ts';
import type { RoomJournal } from './journal.ts';
import { RoomRouter } from './router.ts';
import { forAdapter } from './attachments.ts';
import { expandTargets } from '@agent-chat/shared/targets';
import {
  canRetryCodex,
  type DeliveryRecord,
  type MessageRecord,
  type RoomEventRecord,
  type RoomMemberRecord,
} from '@agent-chat/shared';
import type { RoomStore } from './store.ts';
import type { AdapterRegistry } from './adapters/registry.ts';

function nowIso(): string {
  return new Date().toISOString();
}

import {
  MessageIntake,
  topicExpired,
  type SendMessageRequest,
  type SendMessageResult,
} from './message-intake.ts';
import { EnvelopeBuilder } from './envelope-builder.ts';
export type { SendMessageRequest, SendMessageResult } from './message-intake.ts';

export class RoomScheduler {
  private readonly envelopes: EnvelopeBuilder;
  private waking = false;
  private readonly intake: MessageIntake;
  private readonly router: RoomRouter;
  private readonly store: RoomStore;
  private readonly adapters: AdapterRegistry;
  private readonly activeDispatchers = new Set<Promise<void>>();

  private readonly sessions = new Map<string, Promise<void>>();
  private readonly pools = new Map<string, { busy: number; waiters: Array<() => void> }>();

  private readonly durable: boolean;
  private readonly supervisor: TurnSupervisor;
  private detached = false;
  detach() {
    this.detached = this.supervisor.detached = true;
  }
  readonly journal?: RoomJournal;
  constructor(store: RoomStore, adapters: AdapterRegistry, journal?: RoomJournal, durable = false) {
    this.durable = durable;
    this.supervisor = new TurnSupervisor(store, adapters, (key) => !durable && this.sessions.has(key));
    this.journal = journal;
    this.store = store;
    this.adapters = adapters;
    const envelopes = (this.envelopes = new EnvelopeBuilder(store, journal));
    this.intake = new MessageIntake(store, adapters, envelopes);
    this.router = new RoomRouter(store, envelopes, (delivery, message, demo) =>
      this.schedule(delivery, message, demo),
    );
    // Routing can itself commit new messages. Drain the queue in commit order
    // rather than recursing through the scheduler while a round is advancing.
    const events: RoomEventRecord[] = [];
    store.onEvent((event) => {
      if (this.detached) return;
      if (event.eventType === 'dispatch.updated') this.wakeAfterCommit();
      if (!['delivery.updated', 'message.created'].includes(event.eventType)) return;
      events.push(event);
      if (events.length > 1) return;
      try {
        for (const next of events) this.onCommitted(next);
      } finally {
        events.length = 0;
      }
    });
  }

  // Materialize any remaining seats before waking a later round. Coalesce
  // simultaneous receipts and project queue setting changes into one scan.
  private wakeAfterCommit() {
    if (this.waking) return;
    this.waking = true;
    queueMicrotask(() => {
      this.waking = false;
      if (!this.detached && this.store.db.isOpen) this.resumeLeaseWaiters();
    });
  }

  private onCommitted(event: RoomEventRecord) {
    if (event.eventType === 'delivery.updated') {
      const d = event.payload.delivery as DeliveryRecord;
      if (d && ['published', 'cancelled', 'failed'].includes(d.state)) this.wakeAfterCommit();
      const settledSilently =
        d?.state === 'cancelled' && ['passed', 'owner_closed'].includes(d.reasonCode ?? '');
      if (d?.state === 'failed' || settledSilently) {
        this.router.advanceRound(d.id);
        this.router.finishManagerBatch(d);
      }
      if (d?.state === 'cancelled' && d.reasonCode === 'permission_revoked') {
        const b = this.store.getBinding(d.bindingId);
        if (b && d.attemptCount && !this.supervisor.hasJob(d.id) && executionPolicy(b).execution === 'worker')
          void this.adapters
            .get(b.product, b.isDemo)
            .cancel(b, d.id, d.nativeRequestId)
            .catch(() => {
              /* A desktop-owned turn cannot be interrupted safely. */
            });
        this.router.advanceRound(d.id);
      }
      return;
    }
    // A restored historical answer updates the timeline without replaying old @mentions.
    if (event.eventType !== 'message.created' || event.payload.historyOnly) return;
    const answer = event.payload.message as MessageRecord;
    if (!answer.sourceDeliveryId) return;
    this.router.advanceRound(answer.sourceDeliveryId);
    const plan = event.payload.delegation as
      { mode: 'independent' | 'roundtable'; ids: string[]; question: string } | undefined;
    if (!plan) {
      this.router.routeMentions(answer);
      return;
    }
    const req = {
      roomId: answer.roomId,
      fromMemberId: answer.fromMemberId,
      replyToMessageId: answer.id,
      idempotencyKey: 'manager:' + answer.id,
      visibleToMemberIds: answer.visibleTo,
    };
    const result = this.sendMessage({
      ...req,
      mode: plan.mode,
      text: plan.question,
      responderMemberIds: plan.ids,
      managerOrder: true,
    });
    if (!result.ok) this.sendMessage({ ...req, mode: 'post_only', text: '派单未执行 · ' + result.error });
  }

  /** Wait for all currently executing background mock/adapter dispatches (handy for tests). */
  async drain(): Promise<void> {
    await Promise.resolve();
    while (this.activeDispatchers.size) await Promise.allSettled([...this.activeDispatchers]);
  }

  /**
   * Expand product groups / explicit IDs and deduplicate by memberId (Section 08, T20).
   */
  resolveResponders(roomId: string, requestedIds: string[]): RoomMemberRecord[] {
    return expandTargets(this.store.listMembers(roomId), requestedIds);
  }

  /**
   * Atomic write-ahead message submission & budget reservation (Sections 08, 09, 16).
   */
  sendMessage(req: SendMessageRequest): SendMessageResult {
    // The read/validate/reserve sequence shares a write lock with other SQLite clients.
    const result = this.store.transaction(() => this.intake.reserveMessage(req));
    if (result.ok && result.message && result.dispatchDemo !== undefined) {
      for (const del of result.deliveries ?? []) this.schedule(del, result.message, result.dispatchDemo);
    }
    const { dispatchDemo: _internal, ...response } = result;
    return response;
  }

  sweep() {
    const db = this.store.db,
      ts = nowIso();
    this.store.transaction(() => {
      const stale = db
        .prepare(
          `SELECT d.id FROM deliveries d JOIN rounds r ON r.id=d.round_id
        JOIN topics t ON t.id=r.topic_id WHERE t.deadline_at<=? AND d.state IN
        ('pending','waiting_approval','submitting','accepted','running','queued_not_woken','unknown_submit')`,
        )
        .all(ts);
      for (const row of stale) {
        const d = this.store.getDelivery(String(row.id))!;
        if (d.state === 'waiting_approval') this.decline(d.id);
        else
          this.store.updateDeliveryState(d.id, {
            state: 'cancelled',
            reasonCode: 'topic_expired',
            errorText: 'topic_expired',
          });
      }
      for (const topic of db
        .prepare(
          `SELECT DISTINCT t.room_id,t.id FROM topics t JOIN rounds r ON r.topic_id=t.id
        JOIN round_members m ON m.round_id=r.id WHERE t.deadline_at<=? AND m.status='reserved'
        AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.round_id=r.id AND d.target_member_id=m.member_id)`,
        )
        .all(ts)) {
        this.store.releaseUnsent(String(topic.room_id), { topicId: String(topic.id) });
      }
      const expired = db
        .prepare(
          `UPDATE approvals SET status='expired',resolved_at=? WHERE status='pending' AND
        (expires_at<=? OR id IN (SELECT a.approval_id FROM delivery_approvals a JOIN deliveries d ON d.id=a.delivery_id WHERE d.state='cancelled'))`,
        )
        .run(ts, ts);
      if (expired.changes) this.store.emitEvent(null, 'approval.expired', {});
      for (const row of db
        .prepare(
          `SELECT d.id FROM deliveries d JOIN delivery_approvals a ON a.delivery_id=d.id
        JOIN approvals p ON p.id=a.approval_id WHERE d.state='waiting_approval' AND p.status IN ('expired','denied')`,
        )
        .all())
        this.decline(String(row.id));
    });
  }

  private decline(id: string) {
    const delivery = this.store.getDelivery(id);
    if (delivery?.state !== 'waiting_approval') return;
    this.store.updateDeliveryState(id, { state: 'cancelled', errorText: '审批拒绝或到期，未执行' });
  }

  decide(id: string, decision: 'allowed' | 'denied', note?: string) {
    this.sweep();
    const row = this.store.db
      .prepare('SELECT delivery_id FROM delivery_approvals WHERE approval_id=?')
      .get(id);
    const d = row && this.store.getDelivery(String(row.delivery_id));
    const msg = d && this.store.getMessage(d.messageId);
    const result = this.store.transaction(() => {
      if (
        row &&
        (!d ||
          !msg ||
          d.state !== 'waiting_approval' ||
          topicExpired(this.store, msg.topicId) ||
          (decision === 'allowed' && !this.store.getMember(d.targetMemberId)?.allowExports))
      )
        return { ok: false, error: '审批已失效或附件权限已撤销' };
      const out = this.store.resolveApproval(id, decision, 'owner', note);
      if (out.ok && d) {
        if (decision === 'denied') this.decline(d.id);
        else this.store.updateDeliveryState(d.id, { state: 'pending' });
      }
      return out;
    });
    if (result.ok && decision === 'allowed' && d && msg) this.schedule(d, msg, false);
    return result;
  }

  releaseClosedTurn(roomId: string, id: string, expected: { state: string; updatedAt: string }) {
    this.store.transaction(() => {
      const d = this.store.getDelivery(id);
      if (
        !d ||
        d.roomId !== roomId ||
        d.state !== expected.state ||
        d.updatedAt !== expected.updatedAt ||
        !this.store.db.prepare('DELETE FROM closed_turns WHERE delivery_id=?').run(id).changes
      )
        throw new RangeError('原会话状态已更新，请刷新消息');
      this.store.emitEvent(roomId, 'delivery.reviewed', { id });
    });
    this.resumeLeaseWaiters();
    return { ok: true };
  }

  review(roomId: string, id: string, adopt: boolean, expected?: { state: string; updatedAt: string }) {
    return this.store.transaction(() => {
      const d = this.store.getDelivery(id);
      if (!d || d.roomId !== roomId || (d.review !== 'waiting' && d.review !== 'check'))
        throw new RangeError('该项已处理或不在本群');
      if (expected && (d.state !== expected.state || d.updatedAt !== expected.updatedAt))
        throw new RangeError('成员状态已更新，请重新查看这条消息');
      if (adopt) {
        if (!d.candidateText) throw new RangeError('没有可采纳的候选文本');
        const original = this.store.getMessage(d.messageId)!;
        const visible = original.visibleTo.filter((key) => this.store.getMember(key)?.leftAt === null);
        const result = this.sendMessage({
          roomId,
          mode: 'post_only',
          responderMemberIds: [],
          replyToMessageId: d.messageId,
          visibleToMemberIds: visible,
          idempotencyKey: 'review:' + id,
          text: '[房主核对后收录] ' + d.candidateText,
        });
        if (!result.ok) throw new RangeError(result.error);
      }
      this.store.db
        .prepare('INSERT INTO reviews VALUES (?,?,?)')
        .run(id, adopt ? 'adopt' : 'close', nowIso());
      holdClosedTurn(this.store, d);
      // Terminal rows keep their original failure or cancellation reason.
      if (d.state === 'failed' || d.state === 'cancelled')
        this.store.emitEvent(roomId, 'delivery.reviewed', { id });
      else
        this.store.updateDeliveryState(id, {
          state: 'cancelled',
          reasonCode: 'owner_closed',
          errorText: '人工结束等待',
        });
      return { ok: true };
    });
  }

  private schedule(del: DeliveryRecord, msg: MessageRecord, demo: boolean): void {
    const key = this.store.getBinding(del.bindingId)?.nativeSessionKey ?? del.bindingId;
    const previous = this.sessions.get(key);
    // A correction for a worker must become visible in SQLite even while
    // its previous dispatcher is still awaiting the native reply.
    if (
      !demo &&
      previous &&
      this.store.transaction(() => {
        const current = this.store.getDelivery(del.id);
        return current?.state !== 'pending' || waitForSession(this.store, current);
      })
    )
      return;
    const run = async () => {
      if (previous) await previous;
      const pool = this.pools.get(del.roomId) ?? { busy: 0, waiters: [] };
      this.pools.set(del.roomId, pool);
      if (pool.busy >= 2) await new Promise<void>((resolve) => pool.waiters.push(resolve));
      else pool.busy++;
      try {
        const journal = this.journal;
        if (journal) {
          // Other subscribers to the same commit enqueue file updates after the router.
          await Promise.resolve();
          await journal.ready(del.roomId);
        }
        await this.executeSingleDelivery(del.id, msg, demo);
      } finally {
        const wake = pool.waiters.shift();
        if (wake) wake();
        else if (--pool.busy === 0) this.pools.delete(del.roomId);
      }
    };
    const task = run().catch((err) => console.error('Delivery dispatch failed', del.id, err));
    this.sessions.set(key, task);
    this.activeDispatchers.add(task);
    void task.then(() => {
      this.activeDispatchers.delete(task);
      if (this.sessions.get(key) === task) this.sessions.delete(key);
      if (
        !demo &&
        !this.detached &&
        ['published', 'cancelled', 'failed'].includes(this.store.getDelivery(del.id)?.state ?? '')
      )
        this.resumeLeaseWaiters();
    });
  }

  private async executeSingleDelivery(
    deliveryId: string,
    origMessage: MessageRecord,
    isDemo: boolean,
  ): Promise<void> {
    const del = this.store.getDelivery(deliveryId);
    if (this.detached || !del || del.state !== 'pending') return;
    const room = this.store.getRoom(del.roomId);
    const member = this.store.getMember(del.targetMemberId);
    const binding = this.store.getBinding(del.bindingId);
    const epoch = this.store.db
      .prepare('SELECT schedule_epoch FROM topics WHERE id=?')
      .get(origMessage.topicId ?? null);
    if (room?.status === 'paused') return; // leave unsent rows pending for explicit resume
    if (
      !room ||
      room.status !== 'active' ||
      Number(epoch?.schedule_epoch) !== del.scheduleEpoch ||
      !member ||
      member.leftAt ||
      member.paused ||
      !binding ||
      binding.status !== 'active' ||
      binding.isDemo !== isDemo ||
      this.store.getConnectorConfig(binding.product, binding.isDemo)?.enabled === false ||
      binding.bindingEpoch !== del.bindingEpoch
    ) {
      this.store.updateDeliveryState(deliveryId, {
        state: 'cancelled',
        reasonCode: 'guard_failed',
        errorText: 'pre_submit_guard_failed',
      });
      return;
    }

    if (
      this.store.roundPolicy(del.roundId)?.observer === member.memberId &&
      (!member.isManager || member.toolScope !== 'collaborate')
    ) {
      this.store.updateDeliveryState(deliveryId, { state: 'cancelled', errorText: '管理员身份已撤销' });
      return;
    }
    if (topicExpired(this.store, origMessage.topicId)) {
      this.store.updateDeliveryState(deliveryId, {
        state: 'cancelled',
        reasonCode: 'topic_expired',
        errorText: 'topic_expired',
      });
      return;
    }
    const nativeOutput = !isDemo && this.store.nativeTarget(origMessage.id, member.memberId);
    if (nativeOutput && !member.allowNativeOutput) {
      this.store.updateDeliveryState(deliveryId, {
        state: 'cancelled',
        reasonCode: 'permission_revoked',
        errorText: '原生产物权限已撤销',
      });
      return;
    }

    const policy = executionPolicy(binding);
    const prefix = policy.preflightPrefix || policy.requestPrefix;
    const claimed = this.store.transaction(() => {
      const current = this.store.getDelivery(deliveryId);
      if (current?.state !== 'pending' || (!isDemo && waitForSession(this.store, current))) return;
      if (!this.store.acquireSessionLease(binding.nativeSessionKey, deliveryId).ok) {
        this.store.updateDeliveryState(deliveryId, {
          state: 'queued_not_woken',
          errorText: '原生会话已有活跃写入租约，等待前序任务释放',
        });
        return;
      }
      if (!isDemo && this.store.getLatestSeq(room.id) > origMessage.seq)
        this.envelopes.refresh(current, origMessage, member, room.name, nativeOutput);
      this.store.updateDeliveryState(deliveryId, {
        state: 'submitting',
        incrementAttempt: true,
        nativeRequestId: prefix ? prefix + deliveryId : null,
      });
      return this.store.getDelivery(deliveryId);
    });
    if (!claimed) return;
    try {
      const adapter = this.adapters.get(binding.product, isDemo || binding.isDemo);
      const finish = timer(this.store, 'delivery', binding.product);
      const input: SubmitDeliveryInput = {
        steer: !!this.store.db
          .prepare(
            `SELECT 1 FROM delivery_supplements s JOIN deliveries p ON p.id=s.parent_id
          WHERE s.delivery_id=? AND p.state IN ('accepted','running','submitting')`,
          )
          .get(deliveryId),
        customBinaryPath: this.store.getConnectorConfig(binding.product, binding.isDemo)?.customBinaryPath,
        ...policy.project?.(this.store, binding.id),
        nativeOutput,
        deliveryId,
        roomId: del.roomId,
        binding,
        canAskOwner:
          !isDemo &&
          member.toolScope === 'collaborate' &&
          (binding.product === 'kimi-code' || binding.product === 'deepseek-harness') &&
          this.store
            .listMembers(del.roomId, false)
            .some((m) => m.memberType === 'human' && origMessage.visibleTo.includes(m.memberId)),
        envelopeText: (this.journal?.hint(member) ?? '') + (claimed.envelopeText ?? origMessage.text),
        promptText: origMessage.text,
        files:
          !isDemo &&
          member.toolScope !== 'reply' &&
          origMessage.attachments?.length &&
          !this.journal?.preferPaths(member, origMessage.id)
            ? forAdapter(this.store.db, origMessage.id, binding.product)
            : [],
        model: member.modelOverride,
        effort: member.effortOverride,
        authorDisplayName: origMessage.fromDisplayName,
        recipientDisplayName: member.displayName,
        isDemo: isDemo || binding.isDemo,
      };
      if (this.durable && policy.execution === 'worker') {
        startTurn(this.store, input);
        while (!this.detached && this.supervisor.hasJob(deliveryId)) {
          await delay(400);
          if (!this.detached) this.supervisor.collectTurns(deliveryId);
        }
        finish(
          this.detached
            ? 'pending'
            : this.store.getDelivery(deliveryId)?.state === 'published'
              ? 'confirmed'
              : 'unknown',
        );
        return;
      }
      const res = await adapter.submit({ ...input, ...turnControls(this.store, input) }).catch((error) => {
        finish('unknown', error);
        throw error;
      });
      finish(
        res.state === 'failed'
          ? 'rejected'
          : res.state === 'unknown_submit' || res.state === 'ambiguous'
            ? 'unknown'
            : res.state === 'candidate'
              ? 'confirmed'
              : 'pending',
        res.errorText ? new Error(res.errorText) : undefined,
      );

      this.supervisor.finishDelivery(deliveryId, res);
    } catch (err) {
      if (this.store.getDelivery(deliveryId)?.state === 'cancelled') return;
      this.store.updateDeliveryState(deliveryId, {
        state: 'unknown_submit',
        errorText: `提交异常（需先对账，禁止盲重发）：${String(err)}`,
      });
    } finally {
      if (!this.supervisor.hasJob(deliveryId))
        this.store.db.prepare('DELETE FROM session_leases WHERE holder_id=?').run(deliveryId);
    }
  }

  /**
   * Stop button: freeze room, cancel cancellable queue items, report un-cancellable external runs (Section 08 rule 6, T10).
   */
  async stopRoom(roomId: string): Promise<{ ok: boolean; cancelled: number; externalWarnings: string[] }> {
    const room = this.store.getRoom(roomId);
    if (!room) return { ok: false, cancelled: 0, externalWarnings: [] };

    // Freeze every local delivery before awaiting any vendor cancellation.
    const active = this.store.transaction(() => {
      this.store.updateRoom(roomId, { status: 'stopped' });
      this.store.db
        .prepare('UPDATE topics SET schedule_epoch = schedule_epoch + 1 WHERE room_id = ?')
        .run(roomId);
      const rows = this.store.db
        .prepare(
          `
        SELECT id FROM deliveries WHERE room_id=? AND state IN
          ('recorded','pending','submitting','accepted','running','queued_not_woken','waiting_approval','candidate','unknown_submit','ambiguous')
      `,
        )
        .all(roomId);
      this.store.releaseUnsent(roomId);
      this.store.db
        .prepare(
          `UPDATE approvals SET status='denied',resolved_at=?,resolution_note='stopped_by_user'
        WHERE room_id=? AND status='pending'`,
        )
        .run(nowIso(), roomId);
      return rows.map((row) => {
        const delivery = this.store.getDelivery(String(row.id))!;
        this.store.updateDeliveryState(delivery.id, {
          state: 'cancelled',
          reasonCode: 'owner_stopped',
          errorText: 'stopped_by_user',
        });
        return delivery;
      });
    });
    const cancelled = active.length;
    const warnings = await Promise.all(
      active.map(async (del) => {
        const binding = this.store.getBinding(del.bindingId);
        const name = del.targetDisplayName ?? del.targetMemberId;
        if (!binding || (!del.attemptCount && !del.nativeRequestId)) return;
        try {
          if (this.supervisor.hasJob(del.id)) {
            if (!(await this.supervisor.workerStopped(del.id)))
              return name + ' · 未收到原会话停止确认，请核对';
            return;
          }
          if (['ambiguous', 'unknown_submit'].includes(del.state))
            return name + ' · 原会话执行状态未知，请核对';
          if (del.state === 'candidate') return;
          const adapter = this.adapters.get(binding.product, room.mode === 'demo' || binding.isDemo);
          const res = await adapter.cancel(binding, del.id, del.nativeRequestId);
          if (!res.cancelled) return name + ' · ' + res.detail;
        } catch {
          return name + ' · 外部取消结果未知';
        }
      }),
    );
    const externalWarnings = warnings.filter((w): w is string => !!w);
    this.store.emitEvent(roomId, 'room.stopped', { cancelled, externalWarnings });
    return { ok: true, cancelled, externalWarnings };
  }

  pauseRoom(roomId: string): boolean {
    if (this.store.getRoom(roomId)?.status === 'stopped') return false;
    const updated = this.store.updateRoom(roomId, { status: 'paused' });
    return Boolean(updated);
  }

  resumeRoom(roomId: string): boolean {
    const room = this.store.getRoom(roomId);
    if (!room) return false;
    this.store.updateRoom(roomId, { status: 'active' });
    if (room.status === 'stopped')
      this.store.db.prepare('UPDATE rooms SET active_topic_id=NULL WHERE id=?').run(roomId);
    this.sweep();
    if (room.status === 'paused') this.resumeCommittedWork(roomId);
    this.resumeLeaseWaiters();
    return true;
  }

  // A crash can separate the reply commit from its in-memory event, or the
  // reservation of a seat from its first dispatch. Never replay an attempt.
  private resumeCommittedWork(roomId?: string) {
    const rows = this.store.db
      .prepare(
        `
      SELECT d.id, d.state, room.mode FROM deliveries d
      JOIN rooms room ON room.id=d.room_id AND room.status='active'
      JOIN rounds r ON r.id=d.round_id AND r.status='active'
      JOIN topics t ON t.id=r.topic_id AND t.schedule_epoch=d.schedule_epoch
      WHERE (? IS NULL OR d.room_id=?) AND (t.deadline_at IS NULL OR t.deadline_at>?)
      AND ((d.state='pending' AND d.attempt_count=0)
        OR ((d.state='published' OR d.state='failed' OR (d.state='cancelled' AND (d.reason_code IN ('permission_revoked','passed','owner_closed')))) AND r.mode IN ('roundtable','debate')
          AND NOT EXISTS (SELECT 1 FROM deliveries later WHERE later.round_id=r.id AND later.rowid>d.rowid)
          AND (EXISTS (SELECT 1 FROM round_members m WHERE m.round_id=r.id AND m.status<>'released' AND NOT EXISTS
              (SELECT 1 FROM deliveries seat WHERE seat.round_id=r.id AND seat.target_member_id=m.member_id)))))
      ORDER BY r.rowid,d.rowid
    `,
      )
      .all(roomId ?? null, roomId ?? null, nowIso());
    for (const row of rows) {
      if (row.state !== 'pending') this.router.advanceRound(String(row.id));
      else {
        const del = this.store.getDelivery(String(row.id))!;
        const msg = this.store.getMessage(del.messageId);
        if (msg) this.schedule(del, msg, row.mode === 'demo');
      }
    }
  }

  addBudget(roomId: string, delta: number | 'fill') {
    if (delta !== 'fill' && (!Number.isSafeInteger(delta) || delta <= 0)) return { ok: false };
    return this.store.transaction(() => {
      const room = this.store.getRoom(roomId);
      if (!room) return { ok: false };
      const gap = room.budgetTotal - room.budgetRemaining;
      const amount = delta === 'fill' ? gap : Math.min(delta, gap);
      if (amount) this.store.refundBudget(roomId, amount);
      return { ok: true, budgetRemaining: room.budgetRemaining + amount };
    });
  }

  private resumeLeaseWaiters() {
    const ready = claimSessionWaiters(this.store);
    for (const d of ready) {
      if (!d) continue;
      const message = this.store.getMessage(d.messageId);
      if (message) this.schedule(d, message, this.store.getRoom(d.roomId)?.mode === 'demo');
    }
  }

  retrySubmit(id: string, updatedAt: unknown) {
    const store = this.store;
    store.transaction(() => {
      const d = store.getDelivery(id);
      if (!d || d.updatedAt !== updatedAt || !canRetryCodex(d) || this.supervisor.hasJob(id))
        throw new RangeError('投递已变化或无法确认未发送，请刷新后核对。');
      const room = store.getRoom(d.roomId);
      const member = store.getMember(d.targetMemberId);
      const binding = store.getBinding(d.bindingId);
      const msg = store.getMessage(d.messageId);
      if (
        this.detached ||
        room?.mode !== 'live' ||
        room.status !== 'active' ||
        !member ||
        member.paused ||
        member.leftAt ||
        member.bindingId !== d.bindingId ||
        binding?.product !== 'codex' ||
        binding.isDemo ||
        binding.status !== 'active' ||
        binding.bindingEpoch !== d.bindingEpoch ||
        store.getConnectorConfig('codex', false)?.enabled === false
      )
        throw new RangeError('请确认群聊、成员和原 Codex 连接均已启用。');
      if (
        !msg ||
        topicExpired(store, msg.topicId) ||
        store.roundRevoked(d.roundId) ||
        (store.nativeTarget(msg.id, member.memberId) && !member.allowNativeOutput) ||
        !store.db
          .prepare(
            `SELECT 1 FROM rounds r JOIN topics t ON t.id=r.topic_id
          WHERE r.id=? AND r.status='active' AND t.id=? AND t.schedule_epoch=?`,
          )
          .get(d.roundId, msg.topicId ?? null, d.scheduleEpoch)
      )
        throw new RangeError('原讨论或授权已失效，请重新发消息。');
      if (
        !store.db
          .prepare(
            "UPDATE round_members SET status='reserved' WHERE round_id=? AND member_id=? AND status='released'",
          )
          .run(d.roundId, d.targetMemberId).changes
      )
        throw new RangeError('原发言额度尚未退回，未重试。');
      if (
        !store.db
          .prepare('UPDATE rooms SET budget_remaining=budget_remaining-1 WHERE id=? AND budget_remaining>0')
          .run(d.roomId).changes
      )
        throw new RangeError('请先补充发言额度。');
      store.db
        .prepare(
          `UPDATE deliveries SET state='queued_not_woken', attempt_count=0, native_request_id=NULL,
        reason_code='queued', error_text='排队中', updated_at=? WHERE id=?`,
        )
        .run(nowIso(), id);
      store.emitEvent(d.roomId, 'room.updated', { room: store.getRoom(d.roomId) });
      store.emitEvent(d.roomId, 'delivery.updated', { delivery: store.getDelivery(id)! });
    });
    this.wakeAfterCommit();
  }

  recheckReply(id: string, collect?: (id: string) => void) {
    return this.supervisor.recheckReply(id, collect);
  }

  async pollNativeReplies() {
    const jobs = this.supervisor.collectTurns();
    this.sweep();
    this.resumeLeaseWaiters();

    const [replies, interactions, closed] = await Promise.all([
      this.supervisor.reconcile(),
      this.adapters.antigravity.pollInteractions(this.store).catch(() => false),
      pollClosedTurns(this.store, this.adapters),
    ]);
    if (closed && !this.detached && this.store.db.isOpen) this.resumeLeaseWaiters();
    return replies || interactions || closed || jobs;
  }

  reconcileOnStartup(): { markedUnknown: number } {
    const ts = nowIso();
    // Before sweeping, remove the old generated ten-minute deadline from
    // current topics. Never reopen a delivery or issue another notification.
    this.store.db
      .prepare(
        `
      UPDATE topics SET deadline_at=NULL
      WHERE id IN (SELECT active_topic_id FROM rooms)
        AND ROUND((julianday(deadline_at)-julianday(created_at))*86400000) BETWEEN 600000 AND 600999
        AND (deadline_at>? OR EXISTS (
          SELECT 1 FROM rounds r JOIN deliveries d ON d.round_id=r.id
          WHERE r.topic_id=topics.id AND d.state IN
            ('pending','waiting_approval','submitting','accepted','running','queued_not_woken','unknown_submit')
        ))
    `,
      )
      .run(ts);
    this.sweep();
    this.supervisor.collectTurns();
    const markedUnknown = this.supervisor.recoverOrphans();
    this.resumeCommittedWork();
    this.resumeLeaseWaiters();
    return { markedUnknown };
  }
}

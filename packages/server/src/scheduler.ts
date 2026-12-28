import { assignmentOpen } from './dispatch.ts';
import {timer} from './diagnostics.ts';
import type { RoomJournal } from './journal.ts';
import { RoomRouter } from './router.ts';
import { newDrop, collectDrop, sealDrop } from './native-exports.ts';
import { forAdapter } from './attachments.ts';
import { expandTargets } from '@agent-chat/shared/targets';
import {
  containsPotentialInjection,
  type DeliveryRecord,
  type DiscussionMode,
  type MessageRecord,
  type RoomMemberRecord,
} from '@agent-chat/shared';
import type { RoomStore } from './store.ts';
import type { AdapterRegistry } from './adapters/registry.ts';

function nowIso(): string {
  return new Date().toISOString();
}

export interface SendMessageRequest {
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

export class RoomScheduler {
  private readonly router: RoomRouter;
  private readonly store: RoomStore;
  private readonly adapters: AdapterRegistry;
  private readonly activeDispatchers = new Set<Promise<void>>();

  private readonly sessions = new Map<string, Promise<void>>();
  private readonly pools = new Map<string, { busy: number; waiters: Array<() => void> }>();

  readonly journal?: RoomJournal;
  constructor(store: RoomStore, adapters: AdapterRegistry, journal?: RoomJournal) {
    this.journal = journal;
    this.store = store;
    this.adapters = adapters;
    this.router = new RoomRouter(
      store,
      adapters,
      (delivery, message, demo) => this.schedule(delivery, message, demo),
      journal,
    );
    // Immediate answers and later MCP replies follow the same committed event.
    store.onEvent((event) => {
      if (event.eventType === 'delivery.updated') {
        const d = event.payload.delivery as DeliveryRecord;
        const settledSilently =
          d?.state === 'cancelled' && ['选择不发言', '人工结束等待'].includes(d.errorText ?? '');
        if (d?.state === 'failed' || settledSilently) {
          this.router.advanceRound(d.id);
          this.router.finishManagerBatch(d);
        }
        if (d?.state === 'cancelled' && d.errorText === '原生产物权限已撤销') {
          const b = this.store.getBinding(d.bindingId);
          const drop = this.store.nativeFolder(d.id);
          if (b && drop && ['codex', 'antigravity'].includes(b.product) && !sealDrop(b, d.id, drop)) {
            this.store.db
              .prepare('UPDATE deliveries SET error_text=? WHERE id=?')
              .run('原生产物权限已撤销，未能锁定专属目录，请核对原窗口', d.id);
          }
          if (b && d.attemptCount && b.product === 'codex')
            void this.adapters
              .get('codex', b.isDemo)
              .cancel(b, d.id, d.nativeRequestId)
              .catch(() => {
                /* A desktop-owned turn cannot be interrupted safely. */
              });
          this.router.advanceRound(d.id);
        }
        return;
      }
      if (event.eventType !== 'message.created') return;
      const answer = event.payload.message as MessageRecord;
      if (!answer.sourceDeliveryId) return;
      this.router.advanceRound(answer.sourceDeliveryId);
      const plan = event.payload.delegation as
        | { mode: 'independent' | 'roundtable'; ids: string[]; question: string }
        | undefined;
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
    });
  }

  /** Wait for all currently executing background mock/adapter dispatches (handy for tests). */
  async drain(): Promise<void> {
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
    const result = this.store.transaction(() => this.router.reserveMessage(req));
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
        else this.store.updateDeliveryState(d.id, { state: 'cancelled', errorText: 'topic_expired' });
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
      db.prepare(
        `UPDATE approvals SET status='expired',resolved_at=? WHERE status='pending' AND
        (expires_at<=? OR id IN (SELECT a.approval_id FROM delivery_approvals a JOIN deliveries d ON d.id=a.delivery_id WHERE d.state='cancelled'))`,
      ).run(ts, ts);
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
          this.router.expired(msg.topicId) ||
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

  review(roomId: string, id: string, adopt: boolean) {
    return this.store.transaction(() => {
      const d = this.store.getDelivery(id);
      if (
        !d ||
        d.roomId !== roomId ||
        ![
          'unknown_submit',
          'ambiguous',
          'cancelled',
          'failed',
          'queued_not_woken',
          'pending',
          'running',
          'accepted',
          'candidate',
        ].includes(d.state) ||
        this.store.db.prepare('SELECT 1 FROM reviews WHERE delivery_id=?').get(id)
      )
        throw new RangeError('该项已处理或不在本群');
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
      this.store.updateDeliveryState(id, { state: 'cancelled', errorText: '人工结束等待' });
      this.store.db
        .prepare('INSERT INTO reviews VALUES (?,?,?)')
        .run(id, adopt ? 'adopt' : 'close', nowIso());
      return { ok: true };
    });
  }

  private complete(id: string, text: string, files?: import('./attachments.ts').Upload[]) {
    const drop = this.store.nativeFolder(id);
    if (drop) {
      const exports = collectDrop(drop, files);
      files = exports.files;
      if (!files.length && text === '[附件]') text = '原生工具没有返回可用的附件。';
      if (exports.skipped) text += '\n[部分产物无效或超过限制，请在原会话核对]';
    }
    return this.store.publishDeliveryReply(id, text, [], files);
  }

  private schedule(del: DeliveryRecord, msg: MessageRecord, demo: boolean): void {
    const key = this.store.getBinding(del.bindingId)?.nativeSessionKey ?? del.bindingId;
    const previous = this.sessions.get(key);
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
    });
  }

  private async executeSingleDelivery(
    deliveryId: string,
    origMessage: MessageRecord,
    isDemo: boolean,
  ): Promise<void> {
    const del = this.store.getDelivery(deliveryId);
    if (!del || del.state !== 'pending') return;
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
      !assignmentOpen(this.store,del.roundId,del.targetMemberId) ||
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
    if (this.router.expired(origMessage.topicId)) {
      this.store.updateDeliveryState(deliveryId, { state: 'cancelled', errorText: 'topic_expired' });
      return;
    }
    const db = this.store.db;
    if (!isDemo && db.prepare('SELECT 1 FROM native_requests WHERE message_id=?').get(origMessage.id)) {
      const grant = db
        .prepare(
          'SELECT p.status FROM delivery_approvals a JOIN approvals p ON a.approval_id=p.id WHERE delivery_id=?',
        )
        .get(deliveryId);
      if (!grant) {
        const approved = this.store.transaction(() => {
          const approval = this.store.createApproval({
            roomId: room.id,
            memberId: member.memberId,
            title: '原生产物 · ' + member.displayName,
            toolName: 'native_output',
            relativePath: '独立目录 / ' + deliveryId,
            scopeSummary:
              (member.product === 'antigravity'
                ? '允许本轮在专属目录中新建文件并回传，不自动允许覆盖、命令或其他路径。'
                : '允许本次原生生图、生成文件和回传。宿主另行控制系统权限。') +
              '\n' +
              del.envelopeText,
            riskLevel: 'high',
          });
          db.prepare('INSERT INTO delivery_approvals VALUES (?,?)').run(deliveryId, approval.id);
          if (
            !containsPotentialInjection(origMessage.text) &&
            !(
              origMessage.replyToMessageId &&
              containsPotentialInjection(this.store.getMessage(origMessage.replyToMessageId)?.text ?? '')
            ) &&
            member.allowExports &&
            member.autoApprove?.includes('native_output') &&
            this.store.resolveApproval(approval.id, 'allowed', 'policy', '成员预授权 · 原生产物').ok
          )
            return true;
          this.store.updateDeliveryState(deliveryId, { state: 'waiting_approval' });
          return false;
        });
        if (!approved) return;
      } else if (grant.status !== 'allowed') return;
    }

    // Acquire exclusive per-native-session write lease (Section 07 & T01)
    const lease = this.store.acquireSessionLease(binding.nativeSessionKey, deliveryId);
    if (!lease.ok) {
      this.store.updateDeliveryState(deliveryId, {
        state: 'queued_not_woken',
        errorText: '原生会话已有活跃写入租约，等待前序任务释放',
      });
      return;
    }

    const nativeOutput = !!this.store.db
      .prepare('SELECT 1 FROM native_requests WHERE message_id=?')
      .get(origMessage.id);
    // A read-only thread probe may take seconds. Its marker is replaced before
    // the first RPC capable of submitting the prompt, never after the receipt.
    const preflight = !isDemo && binding.product === 'codex' && !nativeOutput;
    const permissionWaiters = new Set<() => void>();
    try {
      this.store.updateDeliveryState(deliveryId, {
        state: 'submitting',
        incrementAttempt: true,
        nativeRequestId: isDemo
          ? null
          : binding.product === 'opencode'
            ? 'msg_' + deliveryId
            : binding.product === 'codex'
              ? (preflight ? 'preflight-' : 'agent-chat-') + deliveryId
              : null,
      });
      const adapter = this.adapters.get(binding.product, isDemo || binding.isDemo);
      let outputDir: string | undefined;
      if (nativeOutput) {
        try {
          if (!member.allowExports) throw Error();
          outputDir = newDrop(binding, deliveryId);
          this.store.db.prepare('INSERT INTO native_folders VALUES (?,?)').run(deliveryId, outputDir);
        } catch {
          this.store.refundBudget(del.roomId);
          this.store.updateDeliveryState(deliveryId, {
            state: 'failed',
            errorText: '产物目录不可用或权限已撤销，未发送',
          });
          return;
        }
      }
      const created = binding.product === 'codex' && !binding.isDemo
        ? this.store.db.prepare('SELECT * FROM codex_session_projects WHERE binding_id=?').get(binding.id)
        : undefined;
      const agProject=binding.product==='antigravity' && !binding.isDemo
        ? this.store.db.prepare('SELECT project_id,roots FROM antigravity_session_projects WHERE binding_id=?').get(binding.id)
        : undefined;
      const finish=timer(this.store,'delivery',binding.product);
      const res = await adapter.submit({
        customBinaryPath: this.store.getConnectorConfig(binding.product, binding.isDemo)?.customBinaryPath,
        antigravityProject:agProject ? {
          projectId:agProject.project_id as string|null,roots:JSON.parse(String(agProject.roots)),
        } : undefined,
        codexProject: created ? {
          projectId: created.project_id as string | null,
          roots: JSON.parse(String(created.roots)),
          accountKey: String(created.account_key),
        } : undefined,
        outputDir,
        deliveryId,
        roomId: del.roomId,
        binding,
        envelopeText:
          (outputDir ? '' : (this.journal?.hint(member) ?? '')) + (del.envelopeText ?? origMessage.text),
        promptText: origMessage.text,
        allowExports: member.allowExports,
        files:
          !isDemo &&
          member.toolScope !== 'reply' &&
          origMessage.attachments?.length &&
          (outputDir || !this.journal?.preferPaths(member, origMessage.id))
            ? forAdapter(this.store.db, origMessage.id, binding.product)
            : [],
        model: member.modelOverride,
        effort: member.effortOverride,
        authorDisplayName: origMessage.fromDisplayName,
        recipientDisplayName: member.displayName,
        isDemo: isDemo || binding.isDemo,
        canSubmit: () => {
          const current = this.store.getBinding(binding.id);
          const seat = this.store.getMember(member.memberId);
          const valid =
            assignmentOpen(this.store,del.roundId,del.targetMemberId) &&
            !this.router.expired(origMessage.topicId) &&
            this.store.getDelivery(deliveryId)?.state === 'submitting' &&
            this.store.getRoom(del.roomId)?.status === 'active' &&
            current?.status === 'active' &&
            current.bindingEpoch === del.bindingEpoch &&
            !!seat &&
            !seat.leftAt &&
            !seat.paused &&
            this.store.getConnectorConfig(binding.product, binding.isDemo)?.enabled !== false;
          if (valid && preflight) {
            const advanced = this.store.db
              .prepare(
                `UPDATE deliveries SET native_request_id=?
              WHERE id=? AND state='submitting' AND native_request_id=?`,
              )
              .run('agent-chat-' + deliveryId, deliveryId, 'preflight-' + deliveryId);
            return advanced.changes === 1;
          }
          return valid;
        },
        requestPermission: async (tool, detail, kind) => {
          const valid = () =>
            this.store.getDelivery(deliveryId)?.state === 'running' &&
            assignmentOpen(this.store,del.roundId,del.targetMemberId) &&
            !this.router.expired(origMessage.topicId) &&
            this.store.getRoom(room.id)?.status === 'active' &&
            !this.store.getMember(member.memberId)?.paused;
          if (isDemo || !valid()) return false;
          const a = this.store.createApproval({
            roomId: room.id,
            memberId: member.memberId,
            title: member.displayName + ' · ' + tool,
            toolName: 'acp.allow_once',
            relativePath: binding.projectPath,
            scopeSummary: detail,
            riskLevel: 'high',
            ttlMinutes: 1,
          });
          const db = this.store.db;
          const seatNow = this.store.getMember(member.memberId);
          if (
            kind &&
            ['read', 'edit', 'execute'].includes(kind) &&
            seatNow?.bindingEpoch === del.bindingEpoch &&
            seatNow?.autoApprove?.includes('acp.' + kind)
          ) {
            this.store.resolveApproval(a.id, 'allowed', 'policy', '成员预授权 · ACP ' + kind);
          }
          while (valid() && Date.now() < Date.parse(a.expiresAt)) {
            const status = db.prepare('SELECT status FROM approvals WHERE id=?').get(a.id)?.status;
            if (status !== 'pending') {
              const seat = this.store.getMember(member.memberId);
              const active = this.store.getBinding(binding.id);
              return (
                status === 'allowed' &&
                !!seat &&
                !seat.leftAt &&
                active?.status === 'active' &&
                active.bindingEpoch === del.bindingEpoch &&
                this.store.getConnectorConfig(binding.product, false)?.enabled !== false
              );
            }
            await new Promise<void>((resolve) => {
              const done = () => {
                permissionWaiters.delete(done);
                clearTimeout(timer);
                unsubscribe();
                resolve();
              };
              permissionWaiters.add(done);
              const unsubscribe = this.store.onEvent((event) => {
                if (event.roomId === room.id) done();
              });
              // Guard against expiry or changes from another database connection.
              const timer = setTimeout(
                done,
                Math.max(1, Math.min(2000, Date.parse(a.expiresAt) - Date.now())),
              );
            });
          }
          db.prepare(
            "UPDATE approvals SET status='expired',resolved_at=? WHERE id=? AND status='pending'",
          ).run(nowIso(), a.id);
          return false;
        },
        onRunning: (nativeTurnId) => {
          if (this.store.getDelivery(deliveryId)?.state === 'submitting') {
            this.store.updateDeliveryState(deliveryId, { state: 'running', nativeTurnId });
          }
        },
      }).catch(error=>{finish('unknown',error);throw error});
      finish(res.state==='failed'?'rejected':res.state==='unknown_submit'||res.state==='ambiguous'?'unknown':
        res.state==='candidate'?'confirmed':'pending',res.errorText?new Error(res.errorText):undefined);

      const beforeResult = this.store.getDelivery(deliveryId);
      if (beforeResult?.state === 'cancelled' && res.immediateReplyText)
        this.store.publishDeliveryReply(deliveryId, res.immediateReplyText);
      if (!beforeResult || !['submitting', 'running'].includes(beforeResult.state)) return;
      this.store.transaction(() => {
        // Unsupported recovery never entered session/prompt. Restore this seat's reservation.
        if (
          !isDemo &&
          res.state === 'failed' &&
          beforeResult.state === 'submitting' &&
          ['codex', 'antigravity', 'deepseek-harness', 'kimi-code'].includes(binding.product)
        ) {
          this.store.refundBudget(del.roomId);
        }
        this.store.updateDeliveryState(deliveryId, {
          state: res.state,
          nativeRequestId: res.nativeRequestId ?? null,
          nativeTurnId: res.nativeTurnId ?? null,
          candidateText: res.immediateReplyText ?? null,
          errorText: res.errorText ?? null,
        });
      });

      if (res.immediateReplyText && res.state === 'candidate') {
        this.complete(deliveryId, res.immediateReplyText, res.uploads);
      }
    } catch (err) {
      if (this.store.getDelivery(deliveryId)?.state === 'cancelled') return;
      this.store.updateDeliveryState(deliveryId, {
        state: 'unknown_submit',
        errorText: `提交异常（需先对账，禁止盲重发）：${String(err)}`,
      });
    } finally {
      for (const wake of permissionWaiters) wake();
      this.store.releaseSessionLease(binding.nativeSessionKey, deliveryId);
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
        this.store.updateDeliveryState(delivery.id, { state: 'cancelled', errorText: 'stopped_by_user' });
        return delivery;
      });
    });
    const cancelled = active.length;
    const externalWarnings: string[] = [];
    for (const del of active) {
      const binding = this.store.getBinding(del.bindingId);
      if (!binding || ['pending', 'recorded', 'waiting_approval'].includes(del.state)) continue;
      if (['ambiguous', 'unknown_submit'].includes(del.state)) {
        externalWarnings.push(
          (del.targetDisplayName ?? del.targetMemberId) + ' · 原会话执行状态未知，请核对',
        );
        continue;
      }
      try {
        const adapter = this.adapters.get(binding.product, room.mode === 'demo' || binding.isDemo);
        const res = await adapter.cancel(binding, del.id, del.nativeRequestId);
        if (!res.cancelled)
          externalWarnings.push(`${del.targetDisplayName ?? del.targetMemberId}：${res.detail}`);
      } catch {
        externalWarnings.push(`${del.targetDisplayName ?? del.targetMemberId}：外部取消结果未知`);
      }
    }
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
        OR ((d.state='published' OR d.state='failed' OR (d.state='cancelled' AND (d.error_text LIKE '原生产物权限已撤销%' OR d.error_text IN ('选择不发言','人工结束等待')))) AND r.mode IN ('roundtable','debate')
          AND NOT EXISTS (SELECT 1 FROM deliveries later WHERE later.round_id=r.id AND later.rowid>d.rowid)
          AND (EXISTS (SELECT 1 FROM round_members m WHERE m.round_id=r.id AND m.status<>'released' AND NOT EXISTS
              (SELECT 1 FROM deliveries seat WHERE seat.round_id=r.id AND seat.target_member_id=m.member_id)))))
      ORDER BY d.rowid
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

  addBudget(roomId: string, delta: number): { ok: boolean; budgetRemaining?: number } {
    const room = this.store.getRoom(roomId);
    if (!room || !Number.isSafeInteger(delta) || delta <= 0 || delta > 20) return { ok: false };
    const updated = this.store.updateRoom(roomId, {
      budgetTotal: room.budgetTotal + delta,
      budgetRemaining: room.budgetRemaining + delta,
    });
    return { ok: true, budgetRemaining: updated?.budgetRemaining };
  }

  /**
   * Startup read-only reconciliation (Section 09 & T08):
   * Marks in-flight `submitting` deliveries left over from a crash as `unknown_submit`
   * so they NEVER blindly re-send on restart.
   */
  private pollCursor = 0;
  // A local lease wait has no external receipt. Resume only untouched rows,
  // never a provider queue entry or an uncertain submission.
  private resumeLeaseWaiters() {
    const db = this.store.db;
    const ready = this.store.transaction(() => {
      const now = nowIso();
      db.prepare(
        `DELETE FROM session_leases WHERE expires_at<=? OR EXISTS
        (SELECT 1 FROM deliveries WHERE id=session_leases.holder_id AND state='published')`,
      ).run(now);
      const rows = db
        .prepare(
          `SELECT d.id FROM deliveries d JOIN bindings b ON b.id=d.binding_id
        JOIN members m ON m.member_id=d.target_member_id JOIN rooms r ON r.id=d.room_id
        WHERE d.state='queued_not_woken' AND d.attempt_count=0 AND d.native_request_id IS NULL
        AND r.status='active' AND m.paused=0 AND m.left_at IS NULL AND b.status='active'
        AND NOT EXISTS(SELECT 1 FROM session_leases l WHERE l.native_session_key=b.native_session_key)
        ORDER BY d.rowid LIMIT 16`,
        )
        .all();
      return rows.map((row) =>
        this.store.updateDeliveryState(String(row.id), { state: 'pending', errorText: null }),
      );
    });
    for (const d of ready) {
      if (!d) continue;
      const message = this.store.getMessage(d.messageId);
      if (message) this.schedule(d, message, this.store.getRoom(d.roomId)?.mode === 'demo');
    }
  }

  async pollNativeReplies() {
    this.sweep();
    this.resumeLeaseWaiters();

    const rows = this.store.db
      .prepare(
        `
      SELECT d.id,d.rowid AS cursor FROM deliveries d JOIN bindings b ON b.id=d.binding_id
      JOIN rooms r ON r.id=d.room_id JOIN members m ON m.member_id=d.target_member_id
      WHERE b.is_demo=0 AND b.status='active' AND b.binding_epoch=d.binding_epoch
      AND r.status='active' AND r.mode='live' AND m.left_at IS NULL AND m.paused=0
      AND ((b.product='opencode' AND (d.state IN ('accepted','queued_not_woken','running','unknown_submit')
        OR (d.state='ambiguous' AND d.error_text IS NULL AND EXISTS(SELECT 1 FROM native_folders nf WHERE nf.delivery_id=d.id)))
        AND d.native_request_id='msg_'||d.id) OR
        (b.product='codex' AND d.state IN ('unknown_submit','queued_not_woken') AND d.native_request_id='agent-chat-'||d.id))
      AND d.rowid>?
      ORDER BY d.rowid LIMIT 4`,
      )
      .all(this.pollCursor);
    this.pollCursor = rows.length < 4 ? 0 : Number(rows.at(-1)?.cursor);
    await Promise.all(
      rows.map(async (row) => {
        const d = this.store.getDelivery(String(row.id))!;
        const binding = this.store.getBinding(d.bindingId)!;
        if (this.store.getConnectorConfig(binding.product)?.enabled === false) return;
        if (Date.now() - Date.parse(d.createdAt) > 30 * 60_000) {
          this.store.updateDeliveryState(d.id, {
            state: 'ambiguous',
            errorText: '超过 30 分钟未确认原会话回答，请核对原会话',
          });
          return;
        }
        const nativeOutput = !!this.store.nativeFolder(d.id);
        const result = await this.adapters
          .get(binding.product, false)
          .reconcile(binding, d.id, d.nativeRequestId, nativeOutput);
        if (binding.product === 'codex' && result.state === 'running') return;
        if (d.state === 'ambiguous' && result.state !== 'candidate') {
          if (result.state === 'ambiguous' && this.store.getDelivery(d.id)?.state === d.state)
            this.store.updateDeliveryState(d.id, {
              state: 'ambiguous',
              errorText: '未能唯一匹配原生工具回复，请在原窗口核对',
            });
          return;
        }
        if (
          this.store.getDelivery(d.id)?.state !== d.state ||
          this.store.getRoom(d.roomId)?.status !== 'active' ||
          this.store.getConnectorConfig(binding.product)?.enabled === false ||
          this.store.getMember(d.targetMemberId)?.paused
        )
          return;
        if (result.state === 'candidate' && result.replyText) {
          if (result.nativeTurnId)
            this.store.updateDeliveryState(d.id, { state: d.state, nativeTurnId: result.nativeTurnId });
          this.complete(d.id, result.replyText, result.uploads);
        } else if (result.state !== 'unknown_submit' && result.state !== d.state) {
          this.store.updateDeliveryState(d.id, { state: result.state, errorText: result.errorText ?? null });
        }
      }),
    );
    return rows.length > 0;
  }

  reconcileOnStartup(): { markedUnknown: number } {
    const ts = nowIso();
    this.sweep();
    this.store.db
      .prepare(
        "UPDATE approvals SET status='expired',resolved_at=? WHERE tool_name='acp.allow_once' AND status='pending'",
      )
      .run(ts);
    this.store.transaction(() => {
      const db = this.store.db;
      const probes = db
        .prepare(
          `SELECT d.id,d.round_id,d.target_member_id FROM deliveries d
        JOIN bindings b ON b.id=d.binding_id WHERE b.product='codex' AND d.state='submitting'
        AND d.attempt_count=1 AND d.native_request_id='preflight-'||d.id AND d.native_turn_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM native_requests n WHERE n.message_id=d.message_id)`,
        )
        .all();
      for (const d of probes) {
        db.prepare(
          "UPDATE deliveries SET state='pending',attempt_count=0,native_request_id=NULL WHERE id=?",
        ).run(d.id);
        db.prepare(
          "UPDATE round_members SET status='reserved' WHERE round_id=? AND member_id=? AND status='attempted'",
        ).run(d.round_id, d.target_member_id);
        db.prepare('DELETE FROM session_leases WHERE holder_id=?').run(d.id);
      }
    });
    const res = this.store.db
      .prepare(
        "UPDATE deliveries SET state = 'unknown_submit', error_text = 'recovered_after_crash_needs_reconcile', updated_at = ? WHERE state = 'submitting' OR (state='running' AND (native_request_id='agent-chat-'||id OR binding_id IN (SELECT id FROM bindings WHERE product IN ('kimi-code','deepseek-harness'))))",
      )
      .run(ts);
    this.resumeCommittedWork();
    this.resumeLeaseWaiters();
    return { markedUnknown: Number(res.changes) };
  }
}

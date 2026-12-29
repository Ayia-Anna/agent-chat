import {setTimeout as delay} from 'node:timers/promises';
import {decodeTurn,startTurn,processAlive,turnControls} from './turn-jobs.ts';
import type {SubmitDeliveryInput,SubmitDeliveryResult} from './adapters/types.ts';
import {timer} from './diagnostics.ts';
import type { RoomJournal } from './journal.ts';
import { RoomRouter } from './router.ts';
import { forAdapter } from './attachments.ts';
import { expandTargets } from '@agent-chat/shared/targets';
import {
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
  deliveryMode?: 'queue'|'steer';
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

  private readonly durable: boolean;
  private detached = false;
  detach() { this.detached = true; }
  readonly journal?: RoomJournal;
  constructor(store: RoomStore, adapters: AdapterRegistry, journal?: RoomJournal, durable=false) {
    this.durable=durable;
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
    const result = this.store.transaction(() => {
      const result=this.router.reserveMessage(req);
      if(result.ok && result.dispatchDemo===false && !req.fromMemberId && req.deliveryMode==='steer'){
        for(const d of result.deliveries??[]){
          // Never steer another room's conversation, even for a shared native session.
          this.store.db.prepare(`INSERT OR IGNORE INTO delivery_supplements(delivery_id,parent_id)
            SELECT ?,id FROM deliveries WHERE room_id=? AND binding_id=? AND binding_epoch=?
              AND target_member_id=? AND id<>? AND state IN ('pending','submitting','running','accepted')
              AND NOT EXISTS(SELECT 1 FROM delivery_supplements s WHERE s.delivery_id=deliveries.id AND native_request_id IS NULL)
              ORDER BY rowid DESC LIMIT 1`)
            .run(d.id,d.roomId,d.bindingId,d.bindingEpoch,d.targetMemberId,d.id);
        }
      }
      return result;
    });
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

  review(roomId: string, id: string, adopt: boolean, expected?: {state:string; updatedAt:string}) {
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
      this.store.db.prepare('INSERT INTO reviews VALUES (?,?,?)').run(id, adopt ? 'adopt' : 'close', nowIso());
      // Terminal rows keep their original failure or cancellation reason.
      if (d.state === 'failed' || d.state === 'cancelled')
        this.store.emitEvent(roomId, 'delivery.reviewed', {id});
      else this.store.updateDeliveryState(id, { state: 'cancelled', errorText: '人工结束等待' });
      return { ok: true };
    });
  }

  private complete(id: string, text: string, files?: import('./attachments.ts').Upload[]) {
    return this.store.publishDeliveryReply(id, text, [], files);
  }

  private waitForSession(del:DeliveryRecord,key:string) {
    const db=this.store.db;
    const parent=db.prepare(`SELECT s.parent_id,p.state FROM delivery_supplements s JOIN deliveries p ON p.id=s.parent_id
      WHERE s.delivery_id=?`).get(del.id);
    const product=this.store.getBinding(del.bindingId)?.product;
    if(parent && ['accepted','running','submitting'].includes(String(parent.state)) &&
       (product==='opencode'||product==='antigravity'))return false;
    const busy=db.prepare(`SELECT 1 FROM deliveries d JOIN bindings b ON d.binding_id=b.id
      WHERE b.native_session_key=? AND d.id<>? AND (
        d.state IN ('submitting','running','accepted','unknown_submit')
        OR (d.state='queued_not_woken' AND d.attempt_count>0)
        OR (d.state='pending' AND EXISTS(SELECT 1 FROM rooms WHERE id=d.room_id AND status='active') AND d.rowid<(SELECT rowid FROM deliveries WHERE id=?)))
      LIMIT 1`).get(key,del.id,del.id);
    const ahead=!busy && db.prepare(`SELECT 1 FROM deliveries d JOIN bindings b ON d.binding_id=b.id
      WHERE b.native_session_key=? AND d.state='queued_not_woken' AND d.attempt_count=0
      AND EXISTS(SELECT 1 FROM rooms r JOIN members m ON m.room_id=r.id
        WHERE r.id=d.room_id AND r.status='active' AND m.member_id=d.target_member_id AND m.paused=0 AND m.left_at IS NULL)
      AND d.rowid<(SELECT rowid FROM deliveries WHERE id=?) AND (?=0 OR
        EXISTS(SELECT 1 FROM delivery_supplements WHERE delivery_id=d.id)) LIMIT 1`).get(key,del.id,parent?1:0);
    if(!busy && !ahead)return false;
    this.store.updateDeliveryState(del.id,{state:'queued_not_woken',errorText:parent?'优先排队':'排队中'});
    return true;
  }

  private schedule(del: DeliveryRecord, msg: MessageRecord, demo: boolean): void {
    const key = this.store.getBinding(del.bindingId)?.nativeSessionKey ?? del.bindingId;
    const previous = this.sessions.get(key);
    if(!demo && this.waitForSession(del,key))return;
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
      if (!demo && !this.detached && this.store.getDelivery(del.id)?.state==='published') this.resumeLeaseWaiters();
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
    const nativeOutput = !isDemo && this.store.nativeTarget(origMessage.id, member.memberId);
    if (nativeOutput && !member.allowNativeOutput) {
      this.store.updateDeliveryState(deliveryId, { state: 'cancelled', errorText: '原生产物权限已撤销' });
      return;
    }

    if(!isDemo && this.waitForSession(del,binding.nativeSessionKey))return;
    // Acquire exclusive per-native-session write lease (Section 07 & T01)
    const lease = this.store.acquireSessionLease(binding.nativeSessionKey, deliveryId);
    if (!lease.ok) {
      this.store.updateDeliveryState(deliveryId, {
        state: 'queued_not_woken',
        errorText: '原生会话已有活跃写入租约，等待前序任务释放',
      });
      return;
    }

    // A read-only thread probe may take seconds. Its marker is replaced before
    // the first RPC capable of submitting the prompt, never after the receipt.
    const preflight = !isDemo && binding.product === 'codex' && !nativeOutput;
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
      const created = binding.product === 'codex' && !binding.isDemo
        ? this.store.db.prepare('SELECT * FROM codex_session_projects WHERE binding_id=?').get(binding.id)
        : undefined;
      const agProject=binding.product==='antigravity' && !binding.isDemo
        ? this.store.db.prepare('SELECT project_id,roots FROM antigravity_session_projects WHERE binding_id=?').get(binding.id)
        : undefined;
      const finish=timer(this.store,'delivery',binding.product);
      const input:SubmitDeliveryInput = {
        steer:!!this.store.db.prepare(`SELECT 1 FROM delivery_supplements s JOIN deliveries p ON p.id=s.parent_id
          WHERE s.delivery_id=? AND p.state IN ('accepted','running','submitting')`).get(deliveryId),
        customBinaryPath: this.store.getConnectorConfig(binding.product, binding.isDemo)?.customBinaryPath,
        antigravityProject:agProject ? {
          projectId:agProject.project_id as string|null,roots:JSON.parse(String(agProject.roots)),
        } : undefined,
        codexProject: created ? {
          projectId: created.project_id as string | null,
          roots: JSON.parse(String(created.roots)),
          accountKey: String(created.account_key),
        } : undefined,
        nativeOutput,
        deliveryId,
        roomId: del.roomId,
        binding,
        envelopeText:
          (this.journal?.hint(member) ?? '') + (del.envelopeText ?? origMessage.text),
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
      if (this.durable && !input.isDemo && ['codex','deepseek-harness','kimi-code'].includes(binding.product)) {
        startTurn(this.store,input);
        while (!this.detached && this.hasJob(deliveryId)) {
          await delay(400);
          if(!this.detached)this.collectTurns(deliveryId);
        }
        finish(this.detached?'pending':this.store.getDelivery(deliveryId)?.state==='published'?'confirmed':'unknown');
        return;
      }
      const res = await adapter.submit({...input,...turnControls(this.store,input)})
        .catch(error=>{finish('unknown',error);throw error});
      finish(res.state==='failed'?'rejected':res.state==='unknown_submit'||res.state==='ambiguous'?'unknown':
        res.state==='candidate'?'confirmed':'pending',res.errorText?new Error(res.errorText):undefined);

      this.finishDelivery(deliveryId,res);
    } catch (err) {
      if (this.store.getDelivery(deliveryId)?.state === 'cancelled') return;
      this.store.updateDeliveryState(deliveryId, {
        state: 'unknown_submit',
        errorText: `提交异常（需先对账，禁止盲重发）：${String(err)}`,
      });
    } finally {
      if (!this.hasJob(deliveryId)) this.store.releaseSessionLease(binding.nativeSessionKey, deliveryId);
    }
  }

  private hasJob(id:string) {
    return !!this.store.db.prepare('SELECT 1 FROM turn_jobs WHERE delivery_id=?').get(id);
  }

  private finishDelivery(id:string,res:SubmitDeliveryResult) {
    this.store.transaction(()=>{
      const d=this.store.getDelivery(id);
      if(!d)return;
      if(d.state==='cancelled' && res.immediateReplyText)
        this.store.publishDeliveryReply(id,res.immediateReplyText);
      if(!['submitting','running'].includes(d.state))return;
      if(res.deferred && d.state==='submitting'){
        this.store.db.prepare('UPDATE deliveries SET attempt_count=0 WHERE id=?').run(id);
        this.store.db.prepare("UPDATE round_members SET status='reserved' WHERE round_id=? AND member_id=?").run(d.roundId,d.targetMemberId);
        this.store.updateDeliveryState(id,{state:'queued_not_woken',nativeRequestId:null,errorText:'排队中'});
        return;
      }
      const b=this.store.getBinding(d.bindingId);
      if(b && !b.isDemo && res.state==='failed' && d.state==='submitting' &&
          ['codex','antigravity','deepseek-harness','kimi-code'].includes(b.product))
        this.store.refundBudget(d.roomId);
      this.store.updateDeliveryState(id,{
        state:res.state,nativeRequestId:res.nativeRequestId??d.nativeRequestId,
        nativeTurnId:res.nativeTurnId??d.nativeTurnId,candidateText:res.immediateReplyText??null,
        errorText:res.errorText??null,
      });
      if(res.state==='candidate' && (res.immediateReplyText||res.uploads?.length))
        this.complete(id,res.immediateReplyText||'[附件]',res.uploads);
    });
  }

  // Consume a completed process result and publish it in one transaction.
  // A reboot may remove the process, but never authorizes another prompt.
  private collectTurns(only?:string) {
    const db=this.store.db;
    // Detached workers commit to SQLite without reaching the UI event stream.
    // Relay each accepted supplement once, including after a service restart.
    const merged=db.prepare(`SELECT delivery_id FROM delivery_supplements WHERE merged=1`).all();
    for(const row of merged)this.store.transaction(()=>{
      const d=this.store.getDelivery(String(row.delivery_id));
      if(d && db.prepare('UPDATE delivery_supplements SET merged=2 WHERE delivery_id=? AND merged=1').run(d.id).changes)
        this.store.emitEvent(d.roomId,'delivery.updated',{delivery:d});
    });
    const jobs=db.prepare(`SELECT j.delivery_id,j.pid,j.notified,j.response IS NOT NULL AS done,d.state
      FROM turn_jobs j JOIN deliveries d ON d.id=j.delivery_id WHERE ? IS NULL OR j.delivery_id=?`)
      .all(only??null,only??null);
    for(const job of jobs) {
      const id=String(job.delivery_id);
      if(!job.done && processAlive(Number(job.pid))) {
        // Only a worker that previously reported starting this exact prompt proves it is in flight.
        if(job.notified && job.state==='unknown_submit')
          this.store.updateDeliveryState(id,{state:'running',errorText:null});
        if(!job.notified && job.state==='running'){
          db.prepare('UPDATE turn_jobs SET notified=1 WHERE delivery_id=?').run(id);
          this.store.emitEvent(this.store.getDelivery(id)!.roomId,'turn.started',{id});
        }
        continue;
      }
      try {
        this.store.transaction(()=>{
          const interrupted=db.prepare(`SELECT d.id FROM deliveries d JOIN delivery_supplements s ON s.delivery_id=d.id
            WHERE s.parent_id=? AND d.state='submitting' AND d.error_text='正在补充'`).all(id);
          for(const r of interrupted)this.store.updateDeliveryState(String(r.id),{state:'unknown_submit',errorText:'补充时连接中断，请核对原会话'});
          const row=db.prepare('SELECT response FROM turn_jobs WHERE delivery_id=?').get(id);
          if(!row)return;
          const d=this.store.getDelivery(id)!;
          const b=this.store.getBinding(d.bindingId);
          if(b && row.response && ['running','submitting','unknown_submit'].includes(d.state) &&
            (this.store.getRoom(d.roomId)?.status==='paused' || this.store.getMember(d.targetMemberId)?.paused || this.store.getConnectorConfig(b.product)?.enabled===false))return;
          db.prepare('DELETE FROM turn_jobs WHERE delivery_id=?').run(id);
          db.prepare('DELETE FROM session_leases WHERE holder_id=?').run(id);
          if(row.response) {
            const result=decodeTurn(String(row.response));
            if (d.state==='unknown_submit' && result.state==='candidate')
              this.store.updateDeliveryState(id,{state:'running',errorText:null});
            this.finishDelivery(id,result);
          }
          else if(d.state==='submitting'||d.state==='running')
            this.store.updateDeliveryState(id,{state:'unknown_submit',errorText:'执行进程已断开，未重复发送'});
        });
      } catch(error) {
        // Roll back the entire publication before dealing with an invalid result.
        // Transient storage errors leave the mailbox untouched for the next poll.
        if(!(error instanceof RangeError || error instanceof SyntaxError || error instanceof TypeError)) {
          console.error('暂时无法收取本轮回复',id);
          continue;
        }
        this.store.transaction(()=>{
          const row=db.prepare('DELETE FROM turn_jobs WHERE delivery_id=? RETURNING response').get(id);
          db.prepare('DELETE FROM session_leases WHERE holder_id=?').run(id);
          const d=this.store.getDelivery(id);
          if(!row || !d || !['running','submitting'].includes(d.state))return;
          let text;
          try { text=JSON.parse(String(row.response))?.immediateReplyText; } catch { /* invalid mailbox */ }
          this.store.updateDeliveryState(id,{state:'ambiguous',candidateText:typeof text==='string'?text:null,
            errorText:'无法解析离线回复或附件，请核对原会话'});
        });
      }
    }
    return jobs.length>0;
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
        `DELETE FROM session_leases WHERE (expires_at<=? AND NOT EXISTS(SELECT 1 FROM turn_jobs WHERE delivery_id=holder_id)) OR EXISTS
        (SELECT 1 FROM deliveries WHERE id=session_leases.holder_id AND state='published')`,
      ).run(now);
      const rows = db
        .prepare(
          `SELECT d.id,b.native_session_key FROM deliveries d JOIN bindings b ON b.id=d.binding_id
        LEFT JOIN delivery_supplements s ON s.delivery_id=d.id
        JOIN members m ON m.member_id=d.target_member_id JOIN rooms r ON r.id=d.room_id
        WHERE d.state='queued_not_woken' AND d.attempt_count=0 AND d.native_request_id IS NULL
        AND r.status='active' AND m.paused=0 AND m.left_at IS NULL AND b.status='active'
        AND NOT EXISTS(SELECT 1 FROM session_leases l WHERE l.native_session_key=b.native_session_key)
        AND NOT EXISTS (SELECT 1 FROM deliveries x JOIN bindings xb ON xb.id=x.binding_id
          WHERE xb.native_session_key=b.native_session_key AND (
            x.state IN ('running','accepted','unknown_submit','submitting')
            OR (x.state='pending' AND EXISTS(SELECT 1 FROM rooms WHERE id=x.room_id AND status='active'))
            OR (x.state='queued_not_woken' AND x.attempt_count>0)))
        ORDER BY (s.delivery_id IS NOT NULL) DESC,d.rowid LIMIT 64`,
        )
        .all();
      const seen=new Set<string>();
      return rows.filter(row=>{
        const key=String(row.native_session_key);
        if(seen.has(key))return false;
        seen.add(key);
        return true;
      }).map((row) =>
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
    const jobs=this.collectTurns();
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
        OR (d.state='ambiguous' AND d.error_text IS NULL AND EXISTS(SELECT 1 FROM native_targets n WHERE n.message_id=d.message_id AND n.member_id=d.target_member_id)))
        AND d.native_request_id='msg_'||d.id) OR
        (b.product='codex' AND d.state IN ('unknown_submit','queued_not_woken','running')
          AND d.native_request_id='agent-chat-'||d.id
          AND NOT EXISTS (SELECT 1 FROM turn_jobs j WHERE j.delivery_id=d.id)))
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
        if (binding.product==='codex' && !this.durable && this.sessions.has(binding.nativeSessionKey)) return;
        const nativeOutput = this.store.nativeTarget(d.messageId, d.targetMemberId);
        const result = await this.adapters
          .get(binding.product, false)
          .reconcile(binding, d.id, d.nativeRequestId, nativeOutput, this.store.getConnectorConfig(binding.product)?.customBinaryPath,
            this.store.db.prepare('SELECT delivery_id FROM delivery_supplements WHERE parent_id=?').all(d.id).map(s=>String(s.delivery_id)));
        // Codex returns running without a turn id while the exact prompt is still missing.
        if (binding.product === 'codex' && result.state === 'running' && !result.nativeTurnId) return;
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
        if (binding.product === 'codex' && d.nativeTurnId && result.nativeTurnId && d.nativeTurnId!==result.nativeTurnId) {
          this.store.updateDeliveryState(d.id,{state:'ambiguous',errorText:'Codex 原轮次已变化，请核对原会话'});
          return;
        }
        if(result.mergedInto && binding.product==='opencode'){
          // OpenCode emitted the next known user entry without an intervening idle.
          // Only the last prompt owns the eventual answer.
          this.store.transaction(()=>{
            if(!this.store.db.prepare('SELECT 1 FROM delivery_supplements WHERE delivery_id=? AND parent_id=?').get(result.mergedInto!,d.id))return;
            this.store.updateDeliveryState(d.id,{state:'published',errorText:'已合并'});
            if(this.store.db.prepare("UPDATE round_members SET status='released' WHERE round_id=? AND member_id=? AND status='attempted'")
              .run(d.roundId,d.targetMemberId).changes)this.store.refundBudget(d.roomId);
          });
          return;
        }
        if (result.state === 'candidate' && (result.replyText || result.uploads?.length)) {
          if (result.nativeTurnId)
            this.store.updateDeliveryState(d.id, { state: d.state, nativeTurnId: result.nativeTurnId });
          this.complete(d.id, result.replyText || '[附件]', result.uploads);
        } else if (result.state !== 'unknown_submit' &&
          (result.state !== d.state || (result.nativeTurnId && !d.nativeTurnId))) {
          this.store.updateDeliveryState(d.id, {
            state: result.state, nativeTurnId: result.nativeTurnId ?? d.nativeTurnId, errorText: result.errorText ?? null,
          });
        }
      }),
    );
    return jobs || rows.length > 0;
  }

  reconcileOnStartup(): { markedUnknown: number } {
    const ts = nowIso();
    this.store.db.prepare(`UPDATE deliveries SET state='unknown_submit',error_text=NULL
      WHERE state='ambiguous' AND error_text='超过 30 分钟未确认原会话回答，请核对原会话'
        AND candidate_text IS NULL AND NOT EXISTS (SELECT 1 FROM reviews WHERE delivery_id=deliveries.id)
        AND (native_request_id='agent-chat-'||id OR native_request_id='msg_'||id)`).run();
    // Before sweeping, remove the old generated ten-minute deadline from
    // current topics. Never reopen a delivery or issue another notification.
    this.store.db.prepare(`
      UPDATE topics SET deadline_at=NULL
      WHERE id IN (SELECT active_topic_id FROM rooms)
        AND ROUND((julianday(deadline_at)-julianday(created_at))*86400000) BETWEEN 600000 AND 600999
        AND (deadline_at>? OR EXISTS (
          SELECT 1 FROM rounds r JOIN deliveries d ON d.round_id=r.id
          WHERE r.topic_id=topics.id AND d.state IN
            ('pending','waiting_approval','submitting','accepted','running','queued_not_woken','unknown_submit')
        ))
    `).run(ts);
    this.sweep();
    this.collectTurns();
    this.store.transaction(() => {
      const db = this.store.db;
      const probes = db
        .prepare(
          `SELECT d.id,d.round_id,d.target_member_id FROM deliveries d
        JOIN bindings b ON b.id=d.binding_id WHERE b.product='codex' AND d.state='submitting'
        AND NOT EXISTS(SELECT 1 FROM turn_jobs WHERE delivery_id=d.id)
        AND d.attempt_count=1 AND d.native_request_id='preflight-'||d.id AND d.native_turn_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM native_targets n WHERE n.message_id=d.message_id AND n.member_id=d.target_member_id)`,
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
        "UPDATE deliveries SET state = 'unknown_submit', error_text = 'recovered_after_crash_needs_reconcile', updated_at = ? WHERE NOT EXISTS(SELECT 1 FROM turn_jobs WHERE delivery_id=deliveries.id) AND NOT EXISTS(SELECT 1 FROM delivery_supplements s JOIN turn_jobs j ON j.delivery_id=s.parent_id WHERE s.delivery_id=deliveries.id) AND (state = 'submitting' OR (state='running' AND (native_request_id='agent-chat-'||id OR binding_id IN (SELECT id FROM bindings WHERE product IN ('kimi-code','deepseek-harness')))))",
      )
      .run(ts);
    // Earlier versions could keep a failed notice even after a verified MCP read.
    this.store.db.prepare(`UPDATE deliveries SET state='accepted', error_text=NULL, updated_at=?
      WHERE state IN ('unknown_submit','queued_not_woken') AND native_request_id=id
        AND binding_id IN (SELECT id FROM bindings WHERE product='antigravity' AND is_demo=0)
        AND EXISTS (SELECT 1 FROM reply_challenges WHERE delivery_id=deliveries.id)
        AND NOT EXISTS (SELECT 1 FROM reviews WHERE delivery_id=deliveries.id)`).run(ts);
    this.resumeCommittedWork();
    this.resumeLeaseWaiters();
    return { markedUnknown: Number(res.changes) };
  }
}

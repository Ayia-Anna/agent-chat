import { executionPolicy, productsFor, pollingProducts } from './adapters/execution.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeTurn, processAlive } from './turn-jobs.ts';
import type { SubmitDeliveryResult } from './adapters/types.ts';
import type { RoomStore } from './store.ts';
import type { AdapterRegistry } from './adapters/registry.ts';

// The supervisor reads worker receipts and native histories. It never submits a prompt.
export class TurnSupervisor {
  private readonly store: RoomStore;
  private readonly adapters: AdapterRegistry;
  private pollCursor = 0;
  // Old clients counted a progress notification as a second final answer.
  // Read these completed turns at most once per launch, never resubmit them.
  private readonly checkedLegacyFinals = new Set<string>();
  private readonly localRun: (key: string) => boolean;
  detached = false;
  constructor(store: RoomStore, adapters: AdapterRegistry, localRun: (key: string) => boolean) {
    this.store = store;
    this.adapters = adapters;
    this.localRun = localRun;
  }
  private complete(id: string, text: string, files?: import('./attachments.ts').Upload[]) {
    return this.store.publishDeliveryReply(id, text, [], files);
  }

  // Keep the mailbox until stopRoom has observed the worker's acknowledgement.
  private readonly stopping = new Set<string>();
  async workerStopped(id: string) {
    this.stopping.add(id);
    try {
      const statement = this.store.db.prepare(
        'SELECT cancel_result,response,pid FROM turn_jobs WHERE delivery_id=?',
      );
      const until = Date.now() + 3000;
      do {
        const row = statement.get(id);
        if (!row) return false;
        if (row.cancel_result) return row.cancel_result === 'confirmed';
        if (row.response)
          return ['candidate', 'failed', 'cancelled'].includes(JSON.parse(String(row.response)).state);
        if (!processAlive(Number(row.pid))) return false;
        await delay(60);
      } while (Date.now() < until && !this.detached);
      return false;
    } finally {
      this.stopping.delete(id);
    }
  }

  hasJob(id: string) {
    return !!this.store.db.prepare('SELECT 1 FROM turn_jobs WHERE delivery_id=?').get(id);
  }

  finishDelivery(id: string, res: SubmitDeliveryResult) {
    this.store.transaction(() => {
      const d = this.store.getDelivery(id);
      if (!d) return;
      if (d.state === 'cancelled' && res.immediateReplyText)
        this.store.publishDeliveryReply(id, res.immediateReplyText);
      if (!['submitting', 'running'].includes(d.state)) return;
      if (res.deferred && d.state === 'submitting') {
        this.store.updateDeliveryState(id, {
          state: 'queued_not_woken',
          resetUnsent: true,
          nativeRequestId: null,
          reasonCode: 'queued',
          errorText: '排队中',
        });
        return;
      }
      const b = this.store.getBinding(d.bindingId);
      this.store.updateDeliveryState(id, {
        state: res.state,
        nativeRequestId: res.nativeRequestId ?? d.nativeRequestId,
        nativeTurnId: res.nativeTurnId ?? d.nativeTurnId,
        candidateText: res.immediateReplyText ?? null,
        errorText: res.errorText ?? null,
        reasonCode: res.reasonCode,
        refundRejected: b ? executionPolicy(b).refundBeforeStart : false,
      });
      if (res.state === 'candidate' && (res.immediateReplyText || res.uploads?.length))
        this.complete(id, res.immediateReplyText || '[附件]', res.uploads);
    });
  }

  // Consume a completed process result and publish it in one transaction.
  // A reboot may remove the process, but never authorizes another prompt.
  collectTurns(only?: string) {
    const db = this.store.db;
    // Detached workers commit to SQLite without reaching the UI event stream.
    // Relay each accepted supplement once, including after a service restart.
    const merged = db.prepare(`SELECT delivery_id FROM delivery_supplements WHERE merged=1`).all();
    for (const row of merged)
      this.store.transaction(() => {
        const d = this.store.getDelivery(String(row.delivery_id));
        if (
          d &&
          db.prepare('UPDATE delivery_supplements SET merged=2 WHERE delivery_id=? AND merged=1').run(d.id)
            .changes
        )
          this.store.emitEvent(d.roomId, 'delivery.updated', { delivery: d });
      });
    const jobs = db
      .prepare(
        `SELECT j.delivery_id,j.pid,j.notified,j.response IS NOT NULL AS done,d.state
      FROM turn_jobs j JOIN deliveries d ON d.id=j.delivery_id WHERE ? IS NULL OR j.delivery_id=?`,
      )
      .all(only ?? null, only ?? null);
    for (const job of jobs) {
      const id = String(job.delivery_id);
      if (this.stopping.has(id)) continue;
      if (!job.done && processAlive(Number(job.pid))) {
        // Only a worker that previously reported starting this exact prompt proves it is in flight.
        if (job.notified && job.state === 'unknown_submit')
          this.store.updateDeliveryState(id, { state: 'running', errorText: null });
        if (!job.notified && job.state === 'running') {
          db.prepare('UPDATE turn_jobs SET notified=1 WHERE delivery_id=?').run(id);
          this.store.emitEvent(this.store.getDelivery(id)!.roomId, 'turn.started', { id });
        }
        continue;
      }
      try {
        this.store.transaction(() => {
          const interrupted = db
            .prepare(
              `SELECT d.id FROM deliveries d JOIN delivery_supplements s ON s.delivery_id=d.id
            WHERE s.parent_id=? AND d.state='submitting' AND d.reason_code='supplementing'`,
            )
            .all(id);
          for (const r of interrupted)
            this.store.updateDeliveryState(String(r.id), {
              state: 'unknown_submit',
              errorText: '补充时连接中断，请核对原会话',
            });
          const row = db.prepare('SELECT response FROM turn_jobs WHERE delivery_id=?').get(id);
          if (!row) return;
          const d = this.store.getDelivery(id)!;
          const b = this.store.getBinding(d.bindingId);
          if (
            b &&
            row.response &&
            ['running', 'submitting', 'unknown_submit'].includes(d.state) &&
            (this.store.getRoom(d.roomId)?.status === 'paused' ||
              this.store.getMember(d.targetMemberId)?.paused ||
              this.store.getConnectorConfig(b.product)?.enabled === false)
          )
            return;
          db.prepare('DELETE FROM turn_jobs WHERE delivery_id=?').run(id);
          db.prepare('DELETE FROM session_leases WHERE holder_id=?').run(id);
          if (row.response) {
            const result = decodeTurn(String(row.response));
            if (d.state === 'unknown_submit' && result.state === 'candidate')
              this.store.updateDeliveryState(id, { state: 'running', errorText: null });
            this.finishDelivery(id, result);
          } else if (d.state === 'submitting' || d.state === 'running')
            this.store.updateDeliveryState(id, {
              state: 'unknown_submit',
              errorText: '执行进程已断开，未重复发送',
            });
        });
      } catch (error) {
        // Roll back the entire publication before dealing with an invalid result.
        // Transient storage errors leave the mailbox untouched for the next poll.
        if (!(error instanceof RangeError || error instanceof SyntaxError || error instanceof TypeError)) {
          console.error('暂时无法收取本轮回复', id);
          continue;
        }
        this.store.transaction(() => {
          const row = db.prepare('DELETE FROM turn_jobs WHERE delivery_id=? RETURNING response').get(id);
          db.prepare('DELETE FROM session_leases WHERE holder_id=?').run(id);
          const d = this.store.getDelivery(id);
          if (!row || !d || !['running', 'submitting'].includes(d.state)) return;
          let text;
          try {
            text = JSON.parse(String(row.response))?.immediateReplyText;
          } catch {
            /* invalid mailbox */
          }
          this.store.updateDeliveryState(id, {
            state: 'ambiguous',
            candidateText: typeof text === 'string' ? text : null,
            errorText: '无法解析离线回复或附件，请核对原会话',
          });
        });
      }
    }
    return jobs.length > 0;
  }

  async reconcile() {
    const rows = this.store.db
      .prepare(
        `
      SELECT d.id,d.rowid AS cursor FROM deliveries d JOIN bindings b ON b.id=d.binding_id
      JOIN rooms r ON r.id=d.room_id JOIN members m ON m.member_id=d.target_member_id
      WHERE b.is_demo=0 AND b.status='active' AND b.binding_epoch=d.binding_epoch
      AND r.status='active' AND r.mode='live' AND m.left_at IS NULL AND m.paused=0
      AND d.state IN ('accepted','queued_not_woken','running','unknown_submit','ambiguous')
      AND EXISTS(SELECT 1 FROM json_each(?) policy
        WHERE policy.value->>'product'=b.product AND d.native_request_id=(policy.value->>'prefix')||d.id
          AND ((policy.value->>'mode'='inbox' AND (d.state IN ('accepted','queued_not_woken','running','unknown_submit')
            OR (d.state='ambiguous' AND d.reason_code='pending_tool_review' AND EXISTS(SELECT 1 FROM native_targets n WHERE n.message_id=d.message_id AND n.member_id=d.target_member_id))))
          OR (policy.value->>'mode'='turn'
            AND NOT EXISTS (SELECT 1 FROM turn_jobs j WHERE j.delivery_id=d.id)
            AND (d.state IN ('unknown_submit','queued_not_woken','running')
              OR (d.state='ambiguous' AND d.reason_code='legacy_final_review'
                AND d.native_turn_id<>'' AND d.candidate_text IS NULL
                AND NOT EXISTS (SELECT 1 FROM reviews WHERE delivery_id=d.id)
                AND NOT EXISTS (SELECT 1 FROM messages WHERE source_delivery_id=d.id)
                AND EXISTS (SELECT 1 FROM rounds WHERE id=d.round_id AND mode='mention')
                AND d.id NOT IN (SELECT value FROM json_each(?)))))))
      AND d.rowid>?
      ORDER BY d.rowid LIMIT 4`,
      )
      .all(pollingProducts, JSON.stringify([...this.checkedLegacyFinals]), this.pollCursor);
    this.pollCursor = rows.length < 4 ? 0 : Number(rows.at(-1)?.cursor);
    await Promise.all(
      rows.map(async (row) => {
        const d = this.store.getDelivery(String(row.id))!;
        const binding = this.store.getBinding(d.bindingId)!;
        if (this.store.getConnectorConfig(binding.product)?.enabled === false) return;
        const policy = executionPolicy(binding);
        if (policy.reconcile === 'turn' && this.localRun(binding.nativeSessionKey)) return;
        const historical = d.state === 'ambiguous' && d.reasonCode === 'legacy_final_review';
        if (historical) this.checkedLegacyFinals.add(d.id);
        const nativeOutput = this.store.nativeTarget(d.messageId, d.targetMemberId);
        const result = await this.adapters.get(binding.product, false).reconcile(
          binding,
          d.id,
          d.nativeRequestId,
          nativeOutput,
          this.store.getConnectorConfig(binding.product)?.customBinaryPath,
          this.store.db
            .prepare('SELECT delivery_id FROM delivery_supplements WHERE parent_id=?')
            .all(d.id)
            .map((s) => String(s.delivery_id)),
        );
        if (historical) {
          if (
            this.detached ||
            result.state !== 'candidate' ||
            !d.nativeTurnId ||
            result.nativeTurnId !== d.nativeTurnId ||
            (!result.replyText && !result.uploads?.length)
          )
            return;
          // A review, pause or stop may have occurred while reading the native history.
          this.store.transaction(() => {
            const current = this.store.getDelivery(d.id);
            if (
              current?.state !== 'ambiguous' ||
              current.reasonCode !== d.reasonCode ||
              current.review !== 'check' ||
              current.candidateText !== null ||
              current.nativeRequestId !== d.nativeRequestId ||
              current.nativeTurnId !== d.nativeTurnId ||
              this.store.getRoom(d.roomId)?.status !== 'active' ||
              this.store.getConnectorConfig(binding.product)?.enabled === false ||
              this.store.getMember(d.targetMemberId)?.paused
            )
              return;
            this.complete(d.id, result.replyText || '[附件]', result.uploads);
          });
          return;
        }
        // Codex returns running without a turn id while the exact prompt is still missing.
        if (policy.reconcile === 'turn' && result.state === 'running' && !result.nativeTurnId) return;
        if (d.state === 'ambiguous' && result.state !== 'candidate') {
          if (result.state === 'ambiguous' && this.store.getDelivery(d.id)?.state === d.state)
            this.store.updateDeliveryState(d.id, {
              state: 'ambiguous',
              reasonCode: 'unmatched_tool',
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
        if (
          policy.reconcile === 'turn' &&
          d.nativeTurnId &&
          result.nativeTurnId &&
          d.nativeTurnId !== result.nativeTurnId
        ) {
          this.store.updateDeliveryState(d.id, {
            state: 'ambiguous',
            errorText: 'Codex 原轮次已变化，请核对原会话',
          });
          return;
        }
        if (result.mergedInto && policy.reconcile === 'inbox') {
          // OpenCode emitted the next known user entry without an intervening idle.
          // Only the last prompt owns the eventual answer.
          this.store.transaction(() => {
            if (
              !this.store.db
                .prepare('SELECT 1 FROM delivery_supplements WHERE delivery_id=? AND parent_id=?')
                .get(result.mergedInto!, d.id)
            )
              return;
            this.store.updateDeliveryState(d.id, {
              state: 'published',
              reasonCode: 'merged',
              errorText: '已合并',
            });
          });
          return;
        }
        if (result.state === 'candidate' && (result.replyText || result.uploads?.length)) {
          if (result.nativeTurnId)
            this.store.updateDeliveryState(d.id, { state: d.state, nativeTurnId: result.nativeTurnId });
          this.complete(d.id, result.replyText || '[附件]', result.uploads);
        } else if (
          result.state !== 'unknown_submit' &&
          (result.state !== d.state || (result.nativeTurnId && !d.nativeTurnId))
        ) {
          this.store.updateDeliveryState(d.id, {
            state: result.state,
            reasonCode: result.state === 'ambiguous' && !result.errorText ? 'pending_tool_review' : null,
            nativeTurnId: result.nativeTurnId ?? d.nativeTurnId,
            errorText: result.errorText ?? null,
          });
        }
      }),
    );
    return rows.length > 0;
  }

  // Restore only untouched preflight probes. Everything else requires
  // reconciliation against a receipt, including older sidecar reads.
  recoverOrphans() {
    const db = this.store.db;
    return this.store.transaction(() => {
      const expired = db
        .prepare(
          `SELECT id FROM deliveries WHERE state='ambiguous' AND reason_code='legacy_timeout'
        AND candidate_text IS NULL AND NOT EXISTS (SELECT 1 FROM reviews WHERE delivery_id=deliveries.id)
        AND (native_request_id='agent-chat-'||id OR native_request_id='msg_'||id)`,
        )
        .all();
      for (const row of expired)
        this.store.updateDeliveryState(String(row.id), { state: 'unknown_submit', errorText: null });
      const probes = db
        .prepare(
          `SELECT d.id FROM deliveries d JOIN bindings b ON b.id=d.binding_id
        WHERE b.product IN (SELECT value FROM json_each(?)) AND d.state='submitting'
          AND NOT EXISTS(SELECT 1 FROM turn_jobs WHERE delivery_id=d.id)
          AND d.attempt_count=1 AND d.native_request_id='preflight-'||d.id AND d.native_turn_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM native_targets n WHERE n.message_id=d.message_id AND n.member_id=d.target_member_id)`,
        )
        .all(productsFor((p) => !!p.preflightPrefix));
      for (const d of probes) {
        this.store.updateDeliveryState(String(d.id), {
          state: 'pending',
          resetUnsent: true,
          nativeRequestId: null,
        });
        db.prepare('DELETE FROM session_leases WHERE holder_id=?').run(d.id);
      }
      const lost = db
        .prepare(
          `SELECT d.id FROM deliveries d JOIN bindings b ON b.id=d.binding_id
        WHERE NOT EXISTS(SELECT 1 FROM turn_jobs WHERE delivery_id=d.id)
          AND NOT EXISTS(SELECT 1 FROM delivery_supplements s JOIN turn_jobs j ON j.delivery_id=s.parent_id WHERE s.delivery_id=d.id)
          AND (d.state='submitting' OR (d.state='running' AND b.product IN (SELECT value FROM json_each(?))))`,
        )
        .all(productsFor((p) => p.execution === 'worker'));
      for (const d of lost)
        this.store.updateDeliveryState(String(d.id), {
          state: 'unknown_submit',
          reasonCode: 'crash_recovered',
          errorText: '重启后等待核对原会话',
        });
      const read = db
        .prepare(
          `SELECT id FROM deliveries WHERE state IN ('unknown_submit','queued_not_woken') AND native_request_id=id
        AND binding_id IN (SELECT id FROM bindings WHERE product IN (SELECT value FROM json_each(?)) AND is_demo=0)
        AND EXISTS (SELECT 1 FROM reply_challenges WHERE delivery_id=deliveries.id)
        AND NOT EXISTS (SELECT 1 FROM reviews WHERE delivery_id=deliveries.id)`,
        )
        .all(productsFor((p) => p.execution === 'sidecar'));
      for (const d of read)
        this.store.updateDeliveryState(String(d.id), { state: 'accepted', errorText: null });
      return lost.length;
    });
  }
}

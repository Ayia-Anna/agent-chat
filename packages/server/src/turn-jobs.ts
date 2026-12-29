import { executionPolicy } from './adapters/execution.ts';
import { bindCodexBranch } from './store/codex-branch.ts';
import { closeInteraction, ensureInteraction, requestInteraction } from './interactions.ts';
import { toolPath } from './attachments.ts';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { RoomStore } from './store.ts';
import { AdapterRegistry } from './adapters/registry.ts';
import type { SubmitDeliveryInput, SubmitDeliveryResult } from './adapters/types.ts';

// Only the adapter owns a process. It cannot start another turn or publish a
// message. Input crosses a private pipe once, the durable mailbox contains the
// finished response until the room service commits it.
export function startTurn(store: RoomStore, input: SubmitDeliveryInput) {
  const path = store.db.location();
  if (!path) throw Error('独立执行需要本地数据库');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./cli.ts', import.meta.url)), 'turn'], {
    windowsHide: true,
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.unref();
  if (!child.pid) throw Error('无法启动执行进程');
  try {
    store.db.prepare('INSERT INTO turn_jobs(delivery_id,pid) VALUES (?,?)').run(input.deliveryId, child.pid);
    child.stdin.end(JSON.stringify({ path, input }));
  } catch (e) {
    child.stdin.destroy();
    throw e;
  }
}

export function turnControls(store: RoomStore, input: SubmitDeliveryInput) {
  const { deliveryId: id, roomId } = input;
  let binding = input.binding;
  function active(state: string, allowPaused = false) {
    const d = store.getDelivery(id);
    if (!d || d.state !== state || d.bindingId !== binding.id || d.roomId !== roomId) return false;
    const seat = store.getMember(d.targetMemberId);
    const current = store.getBinding(binding.id);
    return (
      !!seat &&
      !seat.leftAt &&
      (allowPaused || !seat.paused) &&
      current?.status === 'active' &&
      current.bindingEpoch === d.bindingEpoch &&
      (store.getRoom(roomId)?.status === 'active' ||
        (allowPaused && store.getRoom(roomId)?.status === 'paused')) &&
      (!input.nativeOutput || seat.allowNativeOutput === true) &&
      store.getConnectorConfig(binding.product, binding.isDemo)?.enabled !== false &&
      !!store.db
        .prepare(
          `SELECT 1 FROM rounds r JOIN topics t ON r.topic_id=t.id
        WHERE r.id=? AND t.schedule_epoch=? AND (t.deadline_at IS NULL OR t.deadline_at>?)`,
        )
        .get(d.roundId, d.scheduleEpoch, new Date().toISOString())
    );
  }
  const policy = executionPolicy(binding);
  // Probe without a write transaction. Recheck under the lock only on a hit.
  const next = store.db.prepare(`SELECT d.id,s.supplement_text FROM delivery_supplements s
    JOIN deliveries d ON d.id=s.delivery_id JOIN deliveries p ON p.id=s.parent_id
    JOIN rounds r ON r.id=d.round_id JOIN topics t ON t.id=r.topic_id
    WHERE p.id=? AND p.state='running' AND d.room_id=p.room_id AND d.binding_id=p.binding_id
    AND d.target_member_id=p.target_member_id AND d.binding_epoch=p.binding_epoch
    AND t.schedule_epoch=d.schedule_epoch AND s.merged=0 AND s.supplement_text IS NOT NULL
    AND (t.deadline_at IS NULL OR t.deadline_at>?) AND d.state='queued_not_woken'
    AND d.attempt_count=0 AND d.native_request_id IS NULL AND
    EXISTS(SELECT 1 FROM native_targets n WHERE n.message_id=d.message_id AND n.member_id=d.target_member_id)=?
    ORDER BY d.rowid LIMIT 1`);
  const findNext = () => next.get(id, new Date().toISOString(), input.nativeOutput ? 1 : 0);
  return {
    canAskOwnerNow: () => {
      if (!input.canAskOwner || !store.db.isOpen || !active('running', true)) return false;
      const current = store.getDelivery(id);
      const seat = current && store.getMember(current.targetMemberId);
      return seat?.toolScope === 'collaborate' && seat.bindingId === binding.id && seat.roomId === roomId;
    },
    recordCodexInput: (turnId: string, inputId: string) =>
      store.transaction(() => {
        if (
          binding.product !== 'codex' ||
          !active('running') ||
          store.getDelivery(id)?.nativeTurnId !== turnId
        )
          return false;
        store.db
          .prepare('INSERT INTO codex_answer_inputs(delivery_id,input_id) VALUES (?,?)')
          .run(id, inputId);
        return true;
      }),
    continueCodex: (turnId: string, requestId: string) =>
      store.transaction(() => {
        if (
          binding.product !== 'codex' ||
          !active('running') ||
          store.getDelivery(id)?.nativeTurnId !== turnId
        )
          return false;
        store.updateDeliveryState(id, { state: 'running', nativeRequestId: requestId, nativeTurnId: null });
        return true;
      }),
    canPrepare: () => active('submitting'),
    recordCodexFork: (threadId: string) => {
      if (binding.product === 'codex')
        store.db.prepare('INSERT OR IGNORE INTO pending_codex_forks VALUES (?,?)').run(id, threadId);
    },
    adoptCodexBranch: (threadId: string, title: string) => {
      const nextBinding = store.transaction(() => {
        const next = active('submitting', true) ? bindCodexBranch(store, input, threadId, title) : undefined;
        if (next)
          store.db
            .prepare('DELETE FROM pending_codex_forks WHERE delivery_id=? AND thread_id=?')
            .run(id, threadId);
        return next;
      });
      if (!nextBinding) return false;
      binding = nextBinding;
      return true;
    },
    interaction: (request: import('@agent-chat/shared').InteractionRequest, signal: AbortSignal) =>
      requestInteraction(store, id, request, signal),
    externalInteraction: (waiting: 'approval' | 'question' | null) => {
      for (const type of ['approval', 'question'] as const) {
        const key = 'desktop-' + type;
        if (type !== waiting) closeInteraction(store, id, key);
        else if (active('running')) {
          ensureInteraction(store, id, key, {
            kind: 'external',
            canSkip: false,
            questions: [
              {
                id: type,
                question: type === 'approval' ? '请前往原会话处理授权请求。' : '请前往原会话回答问题。',
              },
            ],
          });
        }
      }
    },
    takeSupplement: (): import('./adapters/types.ts').Supplement | undefined => {
      if (!findNext()) return;
      return store.transaction(() => {
        if (!active('running')) return;
        const row = findNext();
        if (!row) return;
        const extraId = String(row.id);
        store.updateDeliveryState(extraId, {
          state: 'submitting',
          reasonCode: 'supplementing',
          errorText: '正在补充',
        });
        return {
          id: extraId,
          text: String(row.supplement_text),
          settle: (result: 'merged' | 'defer' | 'unknown') =>
            store.transaction(() => {
              if (store.getDelivery(extraId)?.reasonCode !== 'supplementing') return;
              if (result === 'merged') {
                store.db
                  .prepare(
                    'UPDATE delivery_supplements SET merged=1,supplement_text=NULL WHERE delivery_id=?',
                  )
                  .run(extraId);
                store.updateDeliveryState(extraId, {
                  state: 'published',
                  reasonCode: 'supplemented',
                  errorText: '已补充',
                });
              } else if (result === 'defer') {
                store.db
                  .prepare('UPDATE delivery_supplements SET supplement_text=NULL WHERE delivery_id=?')
                  .run(extraId);
                store.updateDeliveryState(extraId, {
                  state: 'queued_not_woken',
                  reasonCode: 'priority_queued',
                  errorText: '优先排队',
                });
              } else
                store.updateDeliveryState(extraId, {
                  state: 'unknown_submit',
                  errorText: '未能确认补充消息，请核对原会话',
                });
            }),
        };
      });
    },
    canSubmit: () =>
      store.transaction(() => {
        if (!active('submitting')) return false;
        if (!policy.preflightPrefix || !policy.requestPrefix) return true;
        return (
          store.db
            .prepare(
              `UPDATE deliveries SET native_request_id=?
        WHERE id=? AND state='submitting' AND native_request_id=?`,
            )
            .run(policy.requestPrefix + id, id, policy.preflightPrefix + id).changes === 1
        );
      }),
    isRunning: () => !input.isDemo && active('running'),
    onRunning: (nativeTurnId?: string) =>
      store.transaction(() => {
        const current = store.getDelivery(id);
        if (
          current?.state === 'submitting' ||
          (current?.state === 'running' && nativeTurnId && !current.nativeTurnId)
        )
          store.updateDeliveryState(id, { state: 'running', nativeTurnId });
      }),
  };
}

// Only the local worker mailbox transports verified project origins. The
// symbol deliberately stays unavailable to ordinary JSON/MCP uploads.
export function encodeTurn(result: SubmitDeliveryResult) {
  return JSON.stringify({ ...result, origins: result.uploads?.map((file) => file[toolPath]) });
}

export function decodeTurn(raw: string): SubmitDeliveryResult {
  const { origins, ...result } = JSON.parse(raw) as SubmitDeliveryResult & { origins?: (string | null)[] };
  result.uploads?.forEach((file, i) => {
    const origin = origins?.[i];
    if (typeof origin === 'string') Object.defineProperty(file, toolPath, { value: origin });
  });
  return result;
}

export async function runTurn() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  const { path, input } = JSON.parse(raw) as { path: string; input: SubmitDeliveryInput };
  const { deliveryId: id, binding } = input;
  if (executionPolicy(binding).execution !== 'worker' || input.isDemo) throw Error('Invalid worker');
  process.env.AGENT_CHAT_DB = path;
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
  const store = new RoomStore(db);
  const job = db.prepare(
    'SELECT j.cancel_requested_at,d.state,d.native_request_id,d.reason_code FROM turn_jobs j JOIN deliveries d ON d.id=j.delivery_id WHERE j.delivery_id=? AND j.pid=? AND j.response IS NULL',
  );
  if (!job.get(id, process.pid)) {
    db.close();
    return;
  }
  const adapter = new AdapterRegistry().get(binding.product, false);
  let cancellation: Promise<void> | undefined;
  function checkCancellation() {
    if (cancellation) return;
    const row = job.get(id, process.pid);
    if (row && !row.cancel_requested_at && (row.state !== 'cancelled' || row.reason_code === 'owner_closed'))
      return;
    cancellation = adapter
      .cancel(binding, id, row?.native_request_id ? String(row.native_request_id) : null)
      .catch(() => ({ cancelled: false }))
      .then((ack) => {
        db.prepare('UPDATE turn_jobs SET cancel_result=? WHERE delivery_id=? AND pid=?').run(
          ack.cancelled ? 'confirmed' : 'unconfirmed',
          id,
          process.pid,
        );
      })
      .catch(() => {
        /* No acknowledgement is safer than reporting success. */
      });
  }
  const check = setInterval(() => {
    try {
      checkCancellation();
    } catch {
      /* transient SQLite lock */
    }
  }, 350);
  let result: SubmitDeliveryResult;
  try {
    result = await adapter.submit({ ...input, ...turnControls(store, input) });
  } catch {
    result = { state: 'unknown_submit', errorText: '原会话连接中断，未重复发送' };
  } finally {
    clearInterval(check);
  }
  await cancellation;
  db.prepare('UPDATE turn_jobs SET response=? WHERE delivery_id=? AND pid=?').run(
    encodeTurn(result),
    id,
    process.pid,
  );
  db.close();
}

export function processAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

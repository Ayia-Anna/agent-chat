import { fieldError, visibleQuestions } from '@agent-chat/shared';
import type { InteractionAnswer, InteractionRecord, InteractionRequest, ProductId } from '@agent-chat/shared';
import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes, type ECDH } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { RoomStore } from './store.ts';
import { nowIso, uid } from './store/shared.ts';

// Only the original active seat may receive an answer. Pauses hide the card
// without ending the native request. The owner must be in the initial audience.
const active = `FROM deliveries d
  JOIN rooms r ON r.id=d.room_id AND r.mode='live'
  JOIN messages m ON m.id=d.message_id AND m.room_id=d.room_id
  JOIN members s ON s.member_id=d.target_member_id AND s.room_id=d.room_id AND s.binding_id=d.binding_id
  JOIN bindings b ON b.id=d.binding_id AND b.binding_epoch=d.binding_epoch
  JOIN rounds rd ON rd.id=d.round_id
  JOIN topics t ON t.id=rd.topic_id AND t.schedule_epoch=d.schedule_epoch
  LEFT JOIN connector_configs c ON c.product=b.product
  WHERE d.state IN ('submitting','running','accepted','queued_not_woken','unknown_submit')
    AND b.is_demo=0 AND b.status='active' AND s.left_at IS NULL
    AND r.status<>'stopped' AND (t.deadline_at IS NULL OR julianday(t.deadline_at)>julianday('now'))
    AND EXISTS (SELECT 1 FROM members h WHERE h.room_id=d.room_id AND h.member_type='human'
      AND h.member_id IN (SELECT value FROM json_each(m.visible_to_json)))`;
const available = `r.status='active' AND s.paused=0 AND coalesce(c.enabled,1)=1`;

// The worker that owns the live RPC keeps its key in memory. A restarted
// web service can still deliver an answer without storing secrets in SQLite
// (including its WAL) or making them readable in update backups.
function replyKey(sender: ECDH, recipient: string, nonce: Buffer) {
  const shared = sender.computeSecret(Buffer.from(recipient, 'base64'));
  return hkdfSync('sha256', shared, nonce, 'agent-chat-interaction-v1', 32);
}

function sealReply(publicKey: string, answer: InteractionAnswer) {
  const sender = createECDH('prime256v1');
  const key = sender.generateKeys('base64');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', replyKey(sender, publicKey, nonce), nonce);
  const data = Buffer.concat([cipher.update(JSON.stringify(answer)), cipher.final()]);
  return JSON.stringify({
    key,
    nonce: nonce.toString('base64'),
    data: data.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  });
}

function openReply(worker: ECDH, encoded: string): InteractionAnswer {
  const box = JSON.parse(encoded);
  const nonce = Buffer.from(box.nonce, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', replyKey(worker, box.key, nonce), nonce);
  cipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return JSON.parse(
    Buffer.concat([cipher.update(Buffer.from(box.data, 'base64')), cipher.final()]).toString('utf8'),
  );
}

function alive(pid: unknown) {
  if (pid == null || pid === process.pid) return true;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function pending(store: RoomStore, suffix: string, ...params: string[]) {
  return pendingRows(
    store,
    'i.*,a.room_id,a.message_id,a.seq,a.target_member_id,a.display_name,a.product,a.native_session_id,a.room_name',
    suffix,
    ...params,
  );
}
function pendingRows(store: RoomStore, columns: string, suffix: string, ...params: string[]) {
  return store.db
    .prepare(
      `SELECT ${columns}
    FROM interactions i JOIN (
      SELECT d.id,d.room_id,d.message_id,m.seq,d.target_member_id,s.display_name,b.product,
        b.native_session_id,r.name room_name ` +
        active +
        ' AND ' +
        available +
        `) a ON a.id=i.delivery_id WHERE i.answer_json IS NULL AND ` +
        suffix +
        ' ORDER BY i.rowid',
    )
    .all(...params)
    .filter((row) => alive(row.owner_pid));
}

export function pendingCounts(store: RoomStore) {
  const counts = new Map<string, number>();
  for (const row of pendingRows(store, 'a.room_id,i.owner_pid', '1')) {
    const id = String(row.room_id);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function record(row: Record<string, unknown>): InteractionRecord {
  const { kind, questions, canSkip, description } = JSON.parse(
    String(row.request_json),
  ) as InteractionRequest;
  return {
    id: String(row.id),
    deliveryId: String(row.delivery_id),
    roomId: String(row.room_id),
    messageId: String(row.message_id),
    memberId: String(row.target_member_id),
    memberName: String(row.display_name),
    nativeSessionId: String(row.native_session_id),
    product: row.product as ProductId,
    seq: Number(row.seq),
    createdAt: String(row.created_at),
    kind,
    ...(description ? { description } : {}),
    questions,
    canSkip,
  };
}

export function listInteractions(store: RoomStore, roomId: string) {
  return pending(store, 'a.room_id=?', roomId).map(record);
}

export function getInteraction(store: RoomStore, id: string) {
  const row = pending(store, 'i.id=?', id)[0];
  return row && record(row);
}

// The tray consumes a single alert per request. Never include the question,
// command line or answers in the notification payload.
export function takeInteractionAlert(store: RoomStore) {
  if (!store.db.prepare('SELECT 1 FROM interactions WHERE answer_json IS NULL AND alerted=0 LIMIT 1').get())
    return;
  const rows = pending(store, 'i.alerted=0');
  if (!rows.length) return;
  return store.transaction(() => {
    const changed = store.db.prepare(
      'UPDATE interactions SET alerted=1 WHERE id=? AND answer_json IS NULL AND alerted=0',
    );
    const fresh = rows.filter((row) => changed.run(row.id).changes);
    const latest = fresh.at(-1);
    if (!latest) return;
    return {
      total: fresh.length,
      mentions: 0,
      latest: {
        roomId: latest.room_id,
        room: latest.room_name,
        messageId: latest.message_id,
        seq: latest.seq,
        sender: latest.display_name,
        interactionKind: record(latest).kind,
      },
    };
  });
}

function parseAnswer(request: InteractionRequest, body: Record<string, unknown>): InteractionAnswer {
  if (request.kind === 'external') throw new RangeError('请在原应用中处理');
  if (body.skip === true && request.canSkip && body.answers === undefined) return { skip: true };
  const input = body.answers;
  if (
    (body.skip !== undefined && body.skip !== false) ||
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).length !== request.questions.length
  )
    throw new RangeError('请回答全部问题');
  const answers: Record<string, string[]> = Object.create(null);
  for (const q of request.questions) {
    const values = (input as Record<string, unknown>)[q.id];
    if (
      !Object.hasOwn(input, q.id) ||
      !Array.isArray(values) ||
      (!q.multiple && values.length > 1) ||
      new Set(values).size !== values.length ||
      values.some((v) => typeof v !== 'string' || !v.trim())
    )
      throw new RangeError('请检查答案');
    const options = new Set(q.options?.map((o) => o.label));
    const allowCustom = request.kind === 'question' && (!options.size || q.allowText);
    if (values.filter((v) => !options.has(v)).length > (allowCustom ? 1 : 0))
      throw new RangeError('请使用题目提供的选项');
    answers[q.id] = values;
  }
  const fields = request.questions.map((q) => answers[q.id]);
  const visible = visibleQuestions(request.questions, fields);
  request.questions.forEach((q, index) => {
    if (!visible[index]) {
      if (fields[index].length) throw new RangeError('不能提交隐藏问题的答案');
      return;
    }
    const problem = fieldError(q, fields[index]);
    if (problem) throw new RangeError(problem);
  });
  return { answers };
}

export function answerInteraction(store: RoomStore, id: string, body: Record<string, unknown>) {
  return store.transaction(() => {
    const row = pending(store, 'i.id=?', id)[0];
    if (!row) return false;
    const request = record(row);
    const answer = parseAnswer(request, body);
    const payload = row.owner_key ? sealReply(String(row.owner_key), answer) : JSON.stringify(answer);
    store.db
      .prepare('UPDATE interactions SET answer_json=? WHERE id=? AND answer_json IS NULL')
      .run(payload, id);
    store.emitEvent(request.roomId, 'interaction.updated', {});
    return true;
  });
}

// Poll-based adapters use a stable key per native question and acknowledge
// consumption only after the host accepts the answer or withdraws the request.
export function ensureInteraction(
  store: RoomStore,
  deliveryId: string,
  key: string,
  request: InteractionRequest,
  workerKey?: string,
): InteractionAnswer | undefined {
  const encoded = JSON.stringify(request);
  const read = store.db.prepare(
    'SELECT request_json,answer_json FROM interactions WHERE delivery_id=? AND native_key=?',
  );
  const lookup = () => read.get(deliveryId, key);
  const cached = lookup();
  if (cached?.request_json === encoded && !cached.answer_json) return;
  if (
    !key ||
    (!workerKey && request.questions.some((q) => q.secret)) ||
    !request.questions.length ||
    request.questions.some((q) => !q.id || !q.question.trim()) ||
    new Set(request.questions.map((q) => q.id)).size !== request.questions.length
  )
    throw new RangeError('无效的原生问题');
  return store.transaction(() => {
    const row = store.db
      .prepare('SELECT d.room_id,(' + available + ') ready ' + active + ' AND d.id=?')
      .get(deliveryId);
    if (!row) return;
    const existing = lookup();
    if (existing?.request_json === encoded) {
      if (existing.answer_json && row.ready)
        return JSON.parse(String(existing.answer_json)) as InteractionAnswer;
      return;
    }
    // A host can revise a request under the same key. Issue a new UI id so a
    // stale click cannot approve a different operation.
    store.db
      .prepare(
        `INSERT OR REPLACE INTO interactions(id,delivery_id,native_key,request_json,owner_pid,owner_key,created_at)
      VALUES (?,?,?,?,?,?,?)`,
      )
      .run(uid('ask'), deliveryId, key, encoded, workerKey ? process.pid : null, workerKey ?? null, nowIso());
    store.emitEvent(String(row.room_id), 'interaction.updated', {});
  });
}

export function closeInteraction(store: RoomStore, deliveryId: string, key: string) {
  if (!store.db.isOpen) return;
  if (
    !store.db.prepare('SELECT 1 FROM interactions WHERE delivery_id=? AND native_key=?').get(deliveryId, key)
  )
    return;
  store.transaction(() => {
    if (
      store.db.prepare('DELETE FROM interactions WHERE delivery_id=? AND native_key=?').run(deliveryId, key)
        .changes
    ) {
      const d = store.getDelivery(deliveryId);
      if (d) store.emitEvent(d.roomId, 'interaction.updated', {});
    }
  });
}

export function expireMissing(store: RoomStore, deliveryId: string, prefix: string, keys: string[]) {
  const rows = store.db.prepare('SELECT native_key FROM interactions WHERE delivery_id=?').all(deliveryId);
  for (const { native_key } of rows) {
    const key = String(native_key);
    if (key.startsWith(prefix) && !keys.includes(key)) closeInteraction(store, deliveryId, key);
  }
}

// The long-lived worker owns the native RPC, even if the UI/server exits.
// Poll only while a question is pending and never acquire an idle writer lock.
export async function requestInteraction(
  store: RoomStore,
  deliveryId: string,
  request: InteractionRequest,
  signal?: AbortSignal,
): Promise<InteractionAnswer | undefined> {
  if (signal?.aborted || !store.db.isOpen) return;
  const key = uid('rpc');
  const worker = createECDH('prime256v1');
  ensureInteraction(store, deliveryId, key, request, worker.generateKeys('base64'));
  try {
    const poll = store.db.prepare(
      'SELECT (SELECT answer_json FROM interactions WHERE delivery_id=d.id AND native_key=?) answer, (' +
        available +
        ') ready ' +
        active +
        ' AND d.id=? AND EXISTS (SELECT 1 FROM interactions WHERE delivery_id=d.id AND native_key=?)',
    );
    while (store.db.isOpen && !signal?.aborted) {
      const item = poll.get(key, deliveryId, key);
      if (!item) return;
      if (item.ready && item.answer) return openReply(worker, String(item.answer));
      await delay(250);
    }
  } finally {
    closeInteraction(store, deliveryId, key);
  }
}

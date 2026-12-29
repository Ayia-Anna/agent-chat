import { setTimeout as delay } from 'node:timers/promises';
import type { InteractionRequest } from '@agent-chat/shared';
import { ensureInteraction } from './interactions.ts';
import type { RoomStore } from './store.ts';

type Args = Record<string, unknown>;

// Verify the hook once in the MCP handler, then recheck the exact delivery,
// seat, scope and unspent reply credential before returning the owner's answer.
export function askOwner(store: RoomStore, args: Args, create = true): Args {
  const { deliveryId, requestId, question, options, multiple, challenge } = args;
  if (
    typeof deliveryId !== 'string' ||
    typeof requestId !== 'string' ||
    !requestId.trim() ||
    typeof challenge !== 'string' ||
    typeof question !== 'string' ||
    !question.trim() ||
    (multiple !== undefined && typeof multiple !== 'boolean') ||
    (options !== undefined &&
      (!Array.isArray(options) ||
        options.some((v) => typeof v !== 'string' || !v.trim()) ||
        new Set(options).size !== options.length))
  )
    return { ok: false, error: '请提供本次投递凭证、固定的 requestId、问题及有效选项' };
  const key = 'room_ask:' + requestId;
  const request: InteractionRequest = {
    kind: 'question',
    canSkip: true,
    questions: [
      {
        id: 'answer',
        question,
        options: options?.map((label) => ({ label })),
        multiple: multiple === true,
        allowText: true,
      },
    ],
  };
  return store.transaction(() => {
    const d = store.getDelivery(deliveryId);
    const member = d && store.getMember(d.targetMemberId);
    const binding = d && store.getBinding(d.bindingId);
    if (
      !d ||
      d.roomId !== args.roomId ||
      d.bindingId !== args.bindingId ||
      binding?.product !== 'antigravity' ||
      binding.isDemo ||
      binding.status !== 'active' ||
      binding.bindingEpoch !== d.bindingEpoch ||
      binding.nativeSessionId !== args.nativeSessionId ||
      !member ||
      member.leftAt ||
      member.paused ||
      member.bindingId !== binding.id ||
      member.toolScope !== 'collaborate' ||
      store.getRoom(d.roomId)?.status !== 'active' ||
      store.getConnectorConfig('antigravity')?.enabled === false ||
      !store.db
        .prepare('SELECT 1 FROM reply_challenges WHERE delivery_id=? AND challenge=?')
        .get(deliveryId, challenge)
    )
      return { ok: false, error: '当前投递凭证无效或无权向房主提问' };
    const find = () =>
      store.db
        .prepare('SELECT request_json FROM interactions WHERE delivery_id=? AND native_key=?')
        .get(deliveryId, key);
    const prior = find();
    if (prior && prior.request_json !== JSON.stringify(request))
      return { ok: false, error: '同一 requestId 不可更改问题或选项' };
    if (!prior && !create) return { ok: false, error: '提问已失效' };
    if (
      !prior &&
      store.db
        .prepare(
          "SELECT 1 FROM interactions WHERE delivery_id=? AND native_key GLOB 'room_ask:*' AND answer_json IS NULL",
        )
        .get(deliveryId)
    )
      return { ok: false, error: '已有待回答的问题，请沿用原 requestId 和原参数查询' };
    const answer = ensureInteraction(store, deliveryId, key, request);
    if (answer)
      return {
        ok: true,
        pending: false,
        requestId,
        skipped: !!answer.skip,
        answers: answer.answers?.answer ?? [],
      };
    if (!prior && !find()) return { ok: false, error: '当前投递不可提问' };
    return { ok: true, pending: true, requestId, notice: '房主尚未回答，请原样重复本次 room_ask 查询。' };
  });
}

// Keep the HTTP call shorter than the host's tool timeout. An idempotent retry
// can read the same answer after a lost response or service restart.
export async function waitForOwner(store: RoomStore, args: Args, pending: Args, stopped: () => boolean) {
  const until = Date.now() + 15000;
  const read = store.db.prepare('SELECT answer_json FROM interactions WHERE delivery_id=? AND native_key=?');
  while (Date.now() < until) {
    await delay(250);
    if (stopped() || !store.db.isOpen) break;
    const row = read.get(String(args.deliveryId), 'room_ask:' + args.requestId);
    if (!row || row.answer_json) return askOwner(store, args, false);
  }
  return pending;
}

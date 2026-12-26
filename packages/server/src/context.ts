import type { RoomMemberRecord } from '@agent-chat/shared';
import type { RoomStore } from './store.ts';

const defaults = { auto: true, tokens: 8192, history: 3, dedup: true };
export function contextOptions(input: unknown = defaults) {
  const v = input as typeof defaults;
  if (
    !v ||
    typeof v.auto !== 'boolean' ||
    typeof v.dedup !== 'boolean' ||
    !Number.isSafeInteger(v.tokens) ||
    v.tokens < 2000 ||
    v.tokens > 32768 ||
    !Number.isSafeInteger(v.history) ||
    v.history < 0 ||
    v.history > 40
  )
    throw new RangeError('上下文预算应为 2000–32768，历史条数应为 0–40');
  return { auto: v.auto, tokens: v.tokens, history: v.history, dedup: v.dedup };
}

export function contextLimits(store: RoomStore, target: RoomMemberRecord) {
  const options = contextOptions(store.getPreferences().context);
  const model = target.modelOverride || target.model;
  const window =
    model && options.auto
      ? store.db
          .prepare('SELECT tokens FROM model_windows WHERE product=? AND model=?')
          .get(target.product, model)?.tokens
      : undefined;
  // Reserve most of the native context for the existing session, tools and reply.
  const maxTokens =
    Number(window) > 0
      ? Math.min(options.tokens, Math.max(1024, Math.floor(Number(window) / 8)))
      : options.tokens;
  return { ...options, maxTokens, maxChars: Math.min(96000, maxTokens * 3) };
}

// Never treat a queued, failed or partial transmission as delivered history.
export function seenSeqs(store: RoomStore, target: RoomMemberRecord, roundId: string) {
  const sent = store.db
    .prepare(
      `SELECT s.seqs FROM context_sent s JOIN deliveries d ON d.id=s.delivery_id
    JOIN rounds r ON r.id=d.round_id WHERE d.target_member_id=? AND d.binding_id=? AND d.binding_epoch=?
    AND d.state='published' AND r.topic_id=(SELECT topic_id FROM rounds WHERE id=?)
    ORDER BY d.rowid DESC LIMIT 16`,
    )
    .all(
      target.memberId,
      target.bindingId ?? null,
      target.bindingId ? (store.getBinding(target.bindingId)?.bindingEpoch ?? null) : null,
      roundId,
    );
  return new Set<number>(sent.flatMap((r) => JSON.parse(String(r.seqs))));
}

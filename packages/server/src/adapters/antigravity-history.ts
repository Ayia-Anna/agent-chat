import type { DatabaseSync } from 'node:sqlite';
// Optional local fallback. No dispatch, discovery or wake-up depends on this schema.
// Antigravity step_format 0. Select only user input (19.2) and visible reply (20.1).
function field(bytes: Uint8Array, wanted: number): Uint8Array | undefined {
  let i = 0;
  function skipVarint() {
    for (let k = 0; k < 10 && i < bytes.length; k++) {
      const byte = bytes[i++];
      if (k === 9 && byte > 1) break;
      if (byte < 128) return;
    }
    throw Error('Invalid step integer');
  }
  function uint32() {
    let n = 0;
    for (let shift = 0; shift < 35 && i < bytes.length; shift += 7) {
      const b = bytes[i++];
      if (shift === 28 && b > 15) throw Error('Step value too large');
      n += (b & 127) * 2 ** shift;
      if (b < 128) return n;
    }
    throw Error('Invalid step');
  }
  while (i < bytes.length) {
    const tag = uint32();
    switch (tag % 8) {
      case 0:
        skipVarint();
        break;
      case 1:
        i += 8;
        break;
      case 5:
        i += 4;
        break;
      case 2: {
        const length = uint32();
        if (length > bytes.length - i) return;
        if (tag === wanted * 8 + 2) return bytes.subarray(i, i + length);
        i += length;
        break;
      }
      default:
        return;
    }
  }
}

export function offlineTurns(db: DatabaseSync, maxBytes: number) {
  const turns: { role: string; text: string }[] = [];
  let budget = maxBytes;
  for (const row of db
    .prepare(
      `SELECT step_type,step_payload FROM steps WHERE step_format=0 AND step_type IN (14,15)
       AND length(step_payload)<=? ORDER BY idx DESC LIMIT 64`,
    )
    .iterate(maxBytes)) {
    const data = row.step_payload;
    if (!(data instanceof Uint8Array)) continue;
    if ((budget -= data.length) < 0) break;
    const user = row.step_type === 14;
    const message = field(data, user ? 19 : 20);
    const visible = message && field(message, user ? 2 : 1);
    if (visible?.length)
      turns.push({
        role: user ? 'user' : 'assistant',
        text: new TextDecoder('utf8', { fatal: true }).decode(visible),
      });
    if (turns.length === 8) break;
  }
  return turns.reverse();
}

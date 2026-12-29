import type { MessageRecord } from '@agent-chat/shared';
import { parseMentions } from '@agent-chat/shared/targets';
import type { RoomStore } from './store.ts';
import { takeInteractionAlert } from './interactions.ts';

// Run inside the message transaction, including when a detached result is
// collected at startup. Never store message contents in the notification queue.
export function queueAlert(store: RoomStore, message: MessageRecord) {
  if (
    message.fromProduct === 'human' ||
    message.kind === 'system' ||
    store.getRoom(message.roomId)?.mode !== 'live'
  )
    return;
  const roster = store.listMembers(message.roomId, false);
  const owner = roster.find((m) => m.memberType === 'human');
  if (
    !owner ||
    !message.visibleTo.includes(owner.memberId) ||
    !roster.some((m) => m.memberId === message.fromMemberId && m.memberType === 'agent' && !m.muted)
  )
    return;
  // Some non-inline adapter replies have no stored mention ranges.
  const tokens = message.mentions?.length ? message.mentions : parseMentions(message.text, roster);
  const mentioned = tokens.some((t) => t.memberId === owner.memberId && !t.automatic);
  store.db
    .prepare('INSERT OR IGNORE INTO desktop_alerts(message_id,mentioned) VALUES (?,?)')
    .run(message.id, Number(mentioned));
}

// One sound per desktop poll. A batch of mentions opens the most recent one.
export function takeAlerts(store: RoomStore) {
  const interaction = takeInteractionAlert(store);
  if (interaction) return interaction;
  const db = store.db;
  if (!db.prepare('SELECT 1 FROM desktop_alerts LIMIT 1').get()) return null;
  return store.transaction(() => {
    const counts = db.prepare('SELECT count(*) total, sum(mentioned) mentions FROM desktop_alerts').get()!;
    if (!counts.total) return null;
    const latest = counts.mentions
      ? db
          .prepare(
            `
      SELECT m.id messageId,m.room_id roomId,m.seq,m.from_display_name sender,r.name room
      FROM desktop_alerts a JOIN messages m ON m.id=a.message_id JOIN rooms r ON r.id=m.room_id
      WHERE a.mentioned=1 ORDER BY a.rowid DESC LIMIT 1`,
          )
          .get()
      : null;
    db.exec('DELETE FROM desktop_alerts');
    return { ...counts, latest };
  });
}

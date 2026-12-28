import type { DatabaseSync } from 'node:sqlite';
import type { RoomRecord } from '@agent-chat/shared';

// Escape metadata only. Message bodies already contain the author's Markdown.
function label(value: string) {
  return value.replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]<>#|~$]/g, '\\$&');
}

export function roomMarkdown(db: DatabaseSync, room: RoomRecord) {
  // One consistent snapshot, with no delivery payloads or filesystem checks on old attachments.
  const messages = db.prepare(`
    SELECT m.seq, m.from_display_name, m.created_at, m.text, parent.seq AS reply_seq,
      (SELECT json_group_array(name ORDER BY rowid) FROM message_files WHERE message_id = m.id) AS files
    FROM messages m
    LEFT JOIN messages parent ON parent.room_id = m.room_id AND parent.id = m.reply_to_message_id
      AND ? IN (SELECT value FROM json_each(parent.visible_to_json))
    WHERE m.room_id = ? AND ? IN (SELECT value FROM json_each(m.visible_to_json))
    ORDER BY m.seq
  `);
  const owner = 'owner_' + room.id;
  const blocks = ['# ' + label(room.name), '项目：' + label(room.projectName)];
  const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false });
  for (const message of messages.iterate(owner, room.id, owner)) {
    const date = new Date(String(message.created_at));
    const stamp = Number.isFinite(date.getTime()) ? ' · ' + time.format(date) : '';
    blocks.push('## #' + message.seq + ' ' + label(String(message.from_display_name)) + stamp);
    if (message.reply_seq) blocks.push('> 回复 #' + message.reply_seq);
    if (message.text) blocks.push(String(message.text));
    const files = JSON.parse(String(message.files)) as string[];
    if (files.length) blocks.push('附件：' + files.map(label).join('、'));
  }
  return blocks.join('\n\n') + '\n';
}

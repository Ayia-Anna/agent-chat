// Read-only snapshot of a completed live acceptance room. No model calls.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';

const [roomId, balance, ...expected] = process.argv.slice(2);
assert.match(roomId ?? '', /^room_[a-z0-9_-]+$/i);
assert.ok(expected.length, 'Supply one product/state/attempts argument per delivery in creation order');
const db = new DatabaseSync(process.env.AGENT_CHAT_AUDIT_DB ||
  join(process.env.LOCALAPPDATA, 'AgentChat', 'data', 'agent-chat.sqlite'), {readOnly:true});
try {
  db.exec('BEGIN');
  const room = db.prepare('SELECT mode,budget_remaining,budget_total FROM rooms WHERE id=?').get(roomId);
  assert.equal(room?.mode,'live');
  assert.equal(`${room.budget_remaining}/${room.budget_total}`,balance);
  const rows = db.prepare(`SELECT b.product,d.binding_id,d.state,d.attempt_count,count(m.id) replies
    FROM deliveries d JOIN bindings b ON b.id=d.binding_id
    LEFT JOIN messages m ON m.source_delivery_id=d.id
    WHERE d.room_id=? GROUP BY d.id ORDER BY d.rowid`).all(roomId);
  assert.deepEqual(rows.map(d=>[d.product,d.state,d.attempt_count].join('/')),expected);
  for (const row of rows) assert.equal(row.replies, Number(row.state==='published'));
  console.log(roomId, balance, rows.length, 'deliveries,', new Set(rows.map(r=>r.binding_id)).size, 'bindings, reply counts OK');
} finally {
  db.close();
}

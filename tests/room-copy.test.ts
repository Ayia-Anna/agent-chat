import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, RoomStore, seedDemoWorkspace } from '../packages/server/src/index.ts';
import { roomMarkdown } from '../packages/server/src/room-copy.ts';

test('room Markdown preserves rich source and visible replies, with names only for files', () => {
  const db = openDatabase(':memory:');
  try {
    const store = new RoomStore(db);
    seedDemoWorkspace(store);
    const room = store.getRoom('room_demo_render')!;
    const body = '公式 $y=x^2$\n\n```mermaid\nflowchart TD\nA --> B\n```';
    db.prepare("UPDATE messages SET text=?, reply_to_message_id='msg_demo_01' WHERE id='msg_demo_02'").run(body);
    db.prepare("UPDATE messages SET text='hidden', visible_to_json='[]' WHERE id='msg_demo_03'").run();
    db.prepare("UPDATE messages SET reply_to_message_id='msg_demo_03' WHERE id='msg_demo_04'").run();
    db.prepare(`INSERT INTO message_files (id,message_id,name,mime,size,sha256,path)
      VALUES ('file','msg_demo_02','设计.md','text/markdown',32,'digest','private/path')`).run();
    const copy = roomMarkdown(db, room);
    assert.ok(copy.startsWith('# ' + room.name));
    assert.ok(copy.includes('> 回复 #1\n\n' + body + '\n\n附件：设计.md'));
    assert.ok(copy.includes('## #4 '));
    assert.doesNotMatch(copy, /hidden|private|digest|msg_demo_|回复 #3|## #3 /);
    assert.doesNotMatch(roomMarkdown(db, store.getRoom('room_demo_mat')!), /设计.md|flowchart/);
  } finally {
    db.close();
  }
});

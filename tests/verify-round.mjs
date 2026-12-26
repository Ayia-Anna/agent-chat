// Read-only check for the three-seat live roundtable. Does not contact any provider.
import assert from 'node:assert/strict';
import {localService} from '../packages/server/src/credentials.ts';
const [roomId, ...pairs] = process.argv.slice(2);
assert.match(roomId ?? '', /^room_[a-z0-9_-]+$/i);
assert.ok(pairs.length > 0 && pairs.length <= 25);
const base = localService().origin + '/v1';
const options = {redirect:'error',signal:AbortSignal.timeout(5000)};
const {token} = await (await fetch(base + '/bootstrap', options)).json();
const response = await fetch(base + '/rooms/' + roomId + '/messages?afterSeq=0&limit=100', {
  ...options, headers:{Authorization:'Bearer ' + token}
});
assert.ok(response.ok);
const {room,messages} = await response.json();
assert.equal(room.mode,'live');
const deliveries = new Set();
for (const [i,pair] of pairs.entries()) {
  assert.match(pair,/^\d{4},\d{4}$/);
  const [a,b] = pair.split(',');
  const turn = messages.slice(i*4,i*4+4);
  const [question,first,second,third] = turn;
  assert.deepEqual(turn.map(m=>m.fromProduct),['human','codex','antigravity','opencode']);
  assert.ok(turn.every(m=>m.roundId===question.roundId));
  assert.equal(question.deliveries.length,3);
  for(const answer of turn.slice(1)) {
    const d = question.deliveries.find(d=>d.id===answer.sourceDeliveryId);
    assert.ok(d && d.state==='published' && d.targetMemberId===answer.fromMemberId);
    assert.ok(!deliveries.has(d.id));
    deliveries.add(d.id);
  }
  assert.ok(!question.text.includes(a) && !question.text.includes(b) && a!==b);
  assert.ok(first.text.includes(a) && !first.text.includes(b));
  assert.ok(second.text.includes(a) && second.text.includes(b));
  assert.ok(third.text.includes(a) && third.text.includes(b));
  console.log('round',i+1,'verified',Math.round((Date.parse(third.createdAt)-Date.parse(question.createdAt))/1000),'seconds');
}
console.log('unique published deliveries',deliveries.size);

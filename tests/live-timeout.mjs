// Explicitly supplied dedicated threads only. This test sends one real prompt per thread.
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {RoomStore,RoomScheduler,AdapterRegistry,openDatabase} from '../packages/server/src/index.ts';
import {CodexRun} from '../packages/server/src/adapters/codex-rpc.ts';
import {locateCodexBinary} from '../packages/server/src/adapters/codex.ts';
const [flag,...threads]=process.argv.slice(2);
assert.equal(flag,'--live');
assert.equal(threads.length,3);
assert.equal(new Set(threads).size,3);
const db=openDatabase(':memory:'),store=new RoomStore(db),adapters=new AdapterRegistry(),scheduler=new RoomScheduler(store,adapters);
const bin=await locateCodexBinary();
const discovered=await adapters.codex.discover(process.cwd());
const roomId=store.createRoom({name:'T06',mode:'live',projectName:'',budgetTotal:3}).id;
const seats=threads.map(id=>{
  const found=discovered.find(t=>t.nativeSessionId===id);
  assert.equal(found?.nativeTitle,'Agent Chat 同名验收');
  const b=store.upsertBinding({...found,product:'codex',displayName:'T06',origin:'original',isDemo:false});
  return store.addMembersBatch(roomId,[{bindingId:b.id}])[0].member.memberId;
});
const standard=adapters.codex.submit.bind(adapters.codex);
adapters.codex.submit=input=>input.binding.nativeSessionId===threads[0]?new CodexRun(1).submit(bin,input):standard(input);
const sent=scheduler.sendMessage({roomId,mode:'independent',confirmedPreview:true,responderMemberIds:seats,
  text:'T06 独立回复测试，心算 1 至 100 的平方和，只回复 T06 和数字结果，不调用工具，不改文件。'});
assert.ok(sent.ok,sent.error);
await scheduler.drain();
const states=()=>sent.deliveries.map(d=>store.getDelivery(d.id).state);
console.log('before reconciliation',states(),sent.deliveries.map(d=>store.getDelivery(d.id).errorText));
assert.deepEqual(states().slice(1),['published','published']);
assert.ok(['queued_not_woken','unknown_submit','running'].includes(states()[0]));
for(let i=0;i<10&&states()[0]!=='published';i++){
  await scheduler.pollNativeReplies();
  await wait(1000);
}
await scheduler.pollNativeReplies();
console.log('reconciled',states(),store.getRoom(roomId).budgetRemaining);
assert.equal(store.getRoom(roomId).budgetRemaining,0);
assert.ok(sent.deliveries.every(d=>store.getDelivery(d.id).attemptCount===1));
assert.equal(states()[0],'published');
db.close();

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRelease, UpdateManager } from '../packages/server/src/updates.ts';

const sha = '4'.repeat(64);
const asset = { name: 'AgentChat.acupdate', size: 4096, state: 'uploaded', digest: 'sha256:'+sha,
  browser_download_url: 'https://github.com/Ayia-Anna/agent-chat/releases/download/v0.2.10/AgentChat.acupdate' };
const release = { tag_name:'v0.2.10', draft:false, prerelease:false, assets:[asset], body:'## Release' };
const manager = (current='0.2.9') => new UpdateManager(async()=>release, current);

test('updates: numeric stable releases and pinned GitHub assets only', () => {
  assert.equal(parseRelease(release,'0.2.9').relation,'newer');
  assert.equal(parseRelease(release,'0.2.10').relation,'same');
  assert.equal(parseRelease(release,'0.3.0').relation,'older');
  for(const change of [{draft:true},{prerelease:true},{tag_name:'v0.3.0-beta'},{tag_name:'../v0.2.10'}])
    assert.throws(()=>parseRelease({...release,...change},'0.2.9'));
  for(const change of [{state:'starter'},{size:129*1024*1024},{digest:''},{browser_download_url:'https://other.invalid/AgentChat.acupdate'}])
    assert.equal(parseRelease({...release,assets:[{...asset,...change}]},'0.2.9').sha,undefined);
});

test('updates: no forced downgrade, unavailable desktop or stale target',async()=>{
  for (const v of ['0.2.10','0.3.0']) {
    const u=manager(v);
    u.poll();
    await u.check();
    assert.throws(()=>u.install('0.2.10'));
  }
  const u=manager();
  await u.check();
  assert.throws(()=>u.install('0.2.10'),/桌面版/);
  u.poll();
  assert.throws(()=>u.install('0.2.11'));
});

test('updates: one download per request, validate package before restart',async()=>{
  const u=manager();
  u.poll();
  await u.check();
  const queue=()=>u.install('0.2.10');
  queue();
  assert.throws(queue);
  assert.deepEqual(u.poll(),{version:'0.2.10',sha});
  assert.equal(u.poll(),null);
  assert.equal(u.report('invalid'),false);
  assert.match(u.status().error!,/校验/);
  queue();u.poll();
  assert.ok(u.report('ready'));
  assert.equal(u.status().phase,'applying');
  assert.equal(u.report('ready'),false);
});

test('updates: failed checks clear the previously offered update',async()=>{
  let n=0;
  const u=new UpdateManager(async()=>{if(n++)throw Error('offline');return release;},'0.2.1');
  u.poll();
  await u.check();
  assert.equal((await u.check()).error,'offline');
  assert.throws(()=>u.install('0.2.10'));
});

test('updates: startup, shared three-hour schedule, offline retry and manual override', async t=>{
  t.mock.timers.enable({apis:['Date'], now:Date.now()});
  let calls=0;
  const u=new UpdateManager(async()=>{
    if (++calls===2) throw Error('offline');
    return release;
  },'0.2.9');
  const start=u.checkIfDue();
  await u.checkIfDue();
  await start;
  assert.equal(calls,1);
  const minute=60000;
  t.mock.timers.tick(179*minute);
  await u.checkIfDue();
  assert.equal(calls,1);
  t.mock.timers.tick(minute);
  await u.checkIfDue();
  assert.equal(u.status().error,'offline');
  t.mock.timers.tick(29*minute);
  await u.checkIfDue();
  assert.equal(calls,2);
  t.mock.timers.tick(minute);
  await u.checkIfDue();
  assert.equal(u.status().relation,'newer');
  await u.check();
  assert.equal(calls,4);
});

test('updates: a stale notice refreshes the selected version without accepting a different release',async t=>{
  t.mock.timers.enable({apis:['Date'], now:Date.now()});
  for (const changed of [true,false]) {
    let calls=0;
    const u=new UpdateManager(async()=>++calls>1 && changed ? {...release,tag_name:'v0.2.11'} : release,'0.2.9');
    await u.checkIfDue();
    t.mock.timers.tick(16*60000);
    u.poll();
    assert.throws(()=>u.install('0.2.10'));
    await u.refreshForInstall('0.2.10');
    if (changed) assert.throws(()=>u.install('0.2.10'));
    else assert.equal(u.install('0.2.10').phase,'queued');
    assert.equal(calls,2);
  }
});

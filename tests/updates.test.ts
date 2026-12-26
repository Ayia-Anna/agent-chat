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
    u.poll(false);
    await u.check();
    assert.throws(()=>u.install('0.2.10',false));
  }
  const u=manager();
  await u.check();
  assert.throws(()=>u.install('0.2.10',false),/桌面版/);
  u.poll(false);
  assert.throws(()=>u.install('0.2.11',false));
  assert.throws(()=>u.install('0.2.10',true),/审批/);
});

test('updates: only one claim, recheck busy at handoff and before restart',async()=>{
  const u=manager();
  u.poll(false);
  await u.check();
  const queue=()=>u.install('0.2.10',false);
  queue();
  assert.throws(queue);
  assert.equal(u.poll(true),null);
  assert.match(u.status().error!,/审批/);
  queue();
  assert.deepEqual(u.poll(false),{version:'0.2.10',sha});
  assert.equal(u.poll(false),null);
  assert.equal(u.report('ready',true),false);
  queue();u.poll(false);
  assert.equal(u.report('invalid',false),false);
  assert.match(u.status().error!,/校验/);
  queue();u.poll(false);
  assert.ok(u.report('ready',false));
  assert.equal(u.status().phase,'applying');
  assert.equal(u.report('ready',false),false);
});

test('updates: failed checks clear the previously offered update',async()=>{
  let n=0;
  const u=new UpdateManager(async()=>{if(n++)throw Error('offline');return release;},'0.2.1');
  u.poll(false);
  await u.check();
  assert.equal((await u.check()).error,'offline');
  assert.throws(()=>u.install('0.2.10',false));
});

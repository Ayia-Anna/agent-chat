"""Windows OpenCode v2 smoke test. Temporary home + queue only, no model invocation."""
import os,subprocess,tempfile,socket,time,json,urllib.request,base64,secrets
from pathlib import Path
with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
 with socket.socket() as sock:
  sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
 key=secrets.token_hex(16)
 env=dict(os.environ,OPENCODE_SERVER_PASSWORD=key, OPENCODE_DB=tmp+'/db.sqlite',HOME=tmp,USERPROFILE=tmp,OPENCODE_DISABLE_AUTOUPDATE='true')
 for k in ['DATA','CACHE','STATE','CONFIG']:env['XDG_'+k+'_HOME']=tmp+'/'+k
 exe=Path(os.environ['LOCALAPPDATA'])/'Programs/ai.opencode.desktop/resources/opencode-cli.exe'
 child=subprocess.Popen([exe,'serve','--hostname','127.0.0.1','--port',str(port)],env=env,cwd=tmp,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,creationflags=subprocess.CREATE_NO_WINDOW)
 url='http://127.0.0.1:'+str(port)
 def req(route,body=None):
  h={'Authorization':'Basic '+base64.b64encode(('opencode:'+key).encode()).decode(),'Content-Type':'application/json'}
  with urllib.request.urlopen(urllib.request.Request(url+route,json.dumps(body).encode() if body else None,headers=h),timeout=3) as r:return json.load(r)
 try:
  for _ in range(36):
   try:print(list(req('/api/info'))[:8]);break
   except Exception as e:time.sleep(.25)
  code=req('/api/pair',{'x':1})['code']
  session=req('/api/session',{'title':'Agent Chat smoke'})['data']['id']
  check="""
import assert from 'node:assert/strict';
import {OpenCodeAdapter} from './packages/server/src/adapters/opencode.ts';
import {configureAccess} from './packages/server/src/opencode-access.ts';
import path from 'node:path';
const endpoint=process.env.TEST_ENDPOINT;
const file=path.join(process.env.HOME,'test.json');
const adapter=new OpenCodeAdapter();
const access=configureAccess(adapter,file);
for(const [kind,value] of [['password',process.env.OPENCODE_SERVER_PASSWORD],['pair',process.env.TEST_CODE]]) {
  const result=await access('PUT',{endpoint,kind,value},()=>false);
  assert.deepEqual(Object.keys(result).sort(),['configured','endpoint']);
  assert.ok(result.configured);
}
const client=new OpenCodeAdapter();
configureAccess(client,file);
const sessions=await client.discover('E:/not-the-session');
const binding=sessions.find(s=>s.nativeSessionId===process.env.TEST_SESSION);
assert.ok(binding);
const orig=await client.sessionRules(binding.nativeSessionId);
const limited=await client.sessionRules(binding.nativeSessionId,{expected:JSON.stringify(orig),permissions:[...orig,{action:'*',resource:'*',effect:'deny'}]});
assert.deepEqual(await client.sessionRules(binding.nativeSessionId,{expected:JSON.stringify(limited),permissions:orig}),orig);
console.log('permission deny + restore passed');
let profile=await client.modelSettings(binding.nativeSessionId);
for(let i=0;i<10&&!profile.options.length;i++){
  await new Promise(r=>setTimeout(r,300));
  profile=await client.modelSettings(binding.nativeSessionId);
}
console.log('models',profile.options.length,profile.options[0]);
if(profile.options.length){
  const option=profile.options.find(o=>o.efforts.length)||profile.options[0],i=option.id.indexOf('/');
  console.log('setting',option.id,option.efforts[0]);
  const result=await client.modelSettings(binding.nativeSessionId,{providerID:option.id.slice(0,i),id:option.id.slice(i+1),variant:option.efforts[0]});
  assert.equal(result.model,option.id);
  if(option.efforts.length)assert.equal(result.effort,option.efforts[0]);
}
const input={files:[{name:'test.txt',uri:'data:text/plain;base64,dGVzdA=='}],deliveryId:'audit_real_01',binding,roomId:'room_test',envelopeText:'queue-only test'};
for(let n=0;n<2;n++) assert.equal((await client.submit(input,false)).state,'accepted');
const id='msg_'+input.deliveryId;
assert.equal((await client.reconcile(binding,input.deliveryId,id)).state,'queued_not_woken');
assert.equal((await client.cancel(binding,input.deliveryId,id)).cancelled,true);
assert.notEqual((await client.reconcile(binding,input.deliveryId,id)).state,'queued_not_woken');
console.log('Basic, pair, reload, empty directory, queue twice, reconcile and cancel passed');
"""
  completed=subprocess.run(['node','--input-type=module','-e',check],env=dict(env,TEST_ENDPOINT=url,TEST_SESSION=session,TEST_CODE=code),capture_output=True,text=True,creationflags=subprocess.CREATE_NO_WINDOW)
  assert completed.returncode==0, completed.stderr[:800]
  assert "reconcile and cancel passed" in completed.stdout
  print(completed.stdout)
 finally:child.terminate();child.wait(timeout=6)
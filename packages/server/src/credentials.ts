import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

export function privateDirectory() {
  return path.resolve(process.env.AGENT_CHAT_CREDENTIAL_DIR || path.join(os.homedir(), '.agent-chat', 'private'));
}

// Restrict the directory BEFORE writing secrets. Windows ignores chmod(0600).
export function secureDirectory(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid private directory');
  if (process.platform !== 'win32') {
    if (stat.uid !== process.getuid?.()) throw new Error('Unexpected credential owner');
    fs.chmodSync(dir, 0o700);
    return;
  }
  const cmd = (exe: string, args: string[]) => execFileSync('powershell.exe',
    ['-NoProfile','-NonInteractive','-Command',exe], {
      encoding: 'utf8', windowsHide: true, timeout: 10000,
      env: { ...process.env, AGENT_CHAT_ACL_PATH: args[0] },
    });
  cmd(`
    $ErrorActionPreference = 'Stop'
    $dir = $env:AGENT_CHAT_ACL_PATH
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
    $acl.AddAccessRule($rule)
    [IO.Directory]::SetAccessControl($dir,$acl)
    $check = [IO.Directory]::GetAccessControl($dir)
    $rules = $check.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
    if (!$check.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid) { throw 'Invalid ACL' }
  `, [dir]);
}

export function writePrivate(file: string, data: unknown) {
  secureDirectory(path.dirname(file));
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    for(let attempt=0;;attempt++){
      try { fs.renameSync(tmp,file); break; }
      catch(error){
        const code=(error as NodeJS.ErrnoException).code;
        if(attempt>=3||!['EPERM','EBUSY'].includes(code??''))throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10<<attempt);
      }
    }
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function localService() {
  const url = new URL(process.env.AGENT_CHAT_SERVER_URL || 'http://127.0.0.1:' + (process.env.AGENT_CHAT_PORT || '43120'));
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) throw new Error('Expected loopback');
  return url;
}

// The stdio process has no room DB. Only persist an explicit Antigravity
// reply accompanied by a fresh root-conversation hook grant. Never queue asks.
function saveReply(url:URL,line:string) {
  try {
    const req=JSON.parse(line);
    if(req.method!=='tools/call'||req.params?.name!=='room_reply')return false;
    const args=req.params.arguments;
    if(!/^del_[a-f0-9]{12}$/.test(args?.deliveryId)||!args?.challenge||!args.bindingId||!args.nativeSessionId)return false;
    const dir=privateDirectory();
    const grantFile=path.join(dir,'reply-grant-'+url.port+'-'+args.deliveryId+'.json');
    const grant=JSON.parse(fs.readFileSync(grantFile,'utf8'));
    const at=Date.now();
    if(!Number.isSafeInteger(grant.at)||grant.at>at||at-grant.at>30000||grant.conversationId!==args.nativeSessionId)return false;
    const dest=path.join(dir,'reply-'+url.port+'-'+args.deliveryId+'.json');
    const tmp=dest+'.'+randomUUID();
    try {
      fs.writeFileSync(tmp,JSON.stringify({grant,at,args}),{mode:0o600,flag:'wx'});
      // A second attempt cannot replace the first accepted answer.
      fs.linkSync(tmp,dest);
    }finally{fs.rmSync(tmp,{force:true})}
    fs.rmSync(grantFile,{force:true});
    return true;
  }catch{return false}
}

// A stdio peer holds no DB, adapter instances or UI token.
export async function forwardMcp() {
  const url = localService();
  const file = path.join(privateDirectory(), 'service-' + url.port + '.json');
  async function dispatch(line:string,request:{id?:unknown;params?:{name?:string}}) {
    function queueReply() {
      if(request?.id===undefined || !saveReply(url,line))return false;
      const queued={ok:true,queued:true,notice:'已在本机保存，群聊恢复后补收。请勿再次发送。'};
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,
        result:{content:[{type:'text',text:JSON.stringify(queued)}]}})+'\n');
      return true;
    }
    let failure = '缺少本机凭据，请先启动同端口的新版 Agent Chat 服务';
    try {
      const readToken=()=>process.env.AGENT_CHAT_MCP_TOKEN || JSON.parse(fs.readFileSync(file,'utf8')).mcp;
      const token = readToken();
      if (!token) throw new Error('No credentials');
      failure = '无法连接本机 Agent Chat 服务，请检查端口 ' + url.port;
      const tool=request?.params?.name;
      const mutation=tool==='room_ask'||tool==='room_reply';
      if(mutation)failure='提交结果未知，请先核对群消息，避免重复投递';
      const post=(token:string)=>fetch(url.origin + '/v1/mcp', {
        method: 'POST', redirect:'error', signal: AbortSignal.timeout(mutation?60000:15000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type':'application/json' }, body: line,
      });
      let res=await post(token);
      // 401 is a pre-dispatch refusal. Never retry a timeout or an uncertain mutation.
      if(res.status===401&&!process.env.AGENT_CHAT_MCP_TOKEN){
        const next=readToken();
        if(next&&next!==token)res=await post(next);
      }
      if (!res.ok) {
        failure = res.status === 401 ? '本机 MCP 凭据失效，请核对服务版本及端口' : '房间服务 HTTP ' + res.status;
        throw new Error('Unavailable');
      }
      if (res.status !== 202) {
        const response=await res.json() as {result?:{isError?:boolean;content?:{text?:string}[]}};
        // A PreToolUse hook may have run in the gap between versions, just
        // before the new server started accepting MCP calls.
        if(tool==='room_reply' && response?.result?.isError &&
           JSON.parse(response.result.content?.[0]?.text??'{}')?.queueReply===true && queueReply())return;
        process.stdout.write(JSON.stringify(response) + '\n');
      }
    } catch {
      if(queueReply())return;
      if (request?.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:request.id,
        error:{code:-32000, message:failure+'。未自动重试。'} }) + '\n');
    }
  }

  // Lifecycle messages are barriers. Bound in-flight requests and stdout buffering.
  const pending=new Set<Promise<void>>();
  for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
    if(!line.trim())continue;
    if(process.stdout.writableNeedDrain)await new Promise<void>(resolve=>process.stdout.once('drain',resolve));
    let request;
    try{request=JSON.parse(line);}
    catch{
      process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Invalid JSON"}}\n');
      continue;
    }
    const method=request?.method;
    if(method!=='tools/call'&&method!=='ping'&&method!=='tools/list'){
      await Promise.all(pending);
      await dispatch(line,request);
      continue;
    }
    if(pending.size>=4)await Promise.race(pending);
    const task=dispatch(line,request).finally(()=>pending.delete(task));
    pending.add(task);
  }
  await Promise.all(pending);
}

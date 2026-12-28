import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runTool} from './process.ts';

export type ConversationService={address:string;csrf:string;version?:string};

// The desktop advertises one registration per hub. Ignore stale registrations,
// non-local addresses, ambiguous owners and unrelated listeners. No secret is
// passed to PowerShell, command lines, the browser, logs or application storage.
export async function desktopConversationService():Promise<ConversationService|null>{
  if(process.platform!=='win32'||!process.env.SystemRoot)return null;
  const directory=path.join(os.homedir(),'.gemini','antigravity','daemon');
  try{
    const entries=await fs.readdir(directory,{withFileTypes:true});
    if(!entries.some(entry=>entry.isFile()&&/^hub_\d+\.json$/.test(entry.name)))return null;
    const powershell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const result=await runTool(powershell,['-NoProfile','-NonInteractive','-Command',String.raw`
      $expected=Join-Path $env:LOCALAPPDATA 'Programs\antigravity\resources\bin\language_server.exe'
      $servers=Get-Process -Name language_server -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $expected }
      foreach($server in $servers) {
        Get-NetTCPConnection -State Listen -OwningProcess $server.Id -LocalAddress 127.0.0.1 -ErrorAction SilentlyContinue |
          ForEach-Object { Write-Output ($server.Id.ToString()+' '+$_.LocalPort) }
      }
    `],7000);
    const owners=new Set(result.stdout.split(/\r?\n/));
    const matches:ConversationService[]=[];
    for(const entry of entries){
      if(!entry.isFile()||!/^hub_\d+\.json$/.test(entry.name))continue;
      const file=path.join(directory,entry.name);
      try{
        if((await fs.stat(file)).size>16384)continue;
        const hub=JSON.parse(await fs.readFile(file,'utf8'));
        if(hub.subclientType!=='hub'||!Number.isSafeInteger(hub.pid)||!Number.isSafeInteger(hub.httpPort)||
           entry.name!=='hub_'+hub.httpPort+'.json'||!owners.has(hub.pid+' '+hub.httpPort)||
           typeof hub.csrfToken!=='string'||!hub.csrfToken||/[\r\n]/.test(hub.csrfToken))continue;
        matches.push({address:'127.0.0.1:'+hub.httpPort,csrf:hub.csrfToken,version:hub.lsVersion});
      }catch{ /* The host can remove a registration during shutdown. */ }
    }
    if(matches.length===1)return matches[0];
  }catch{ /* A missing or inactive desktop still supports manual pairing. */ }
  return null;
}

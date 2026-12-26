// Explicit one-time smoke test; does nothing without an authorized target and a host environment.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const marker = path.join(os.homedir(),'.agent-chat','wake-check');
const target = process.argv[2];
if (!/^[a-f0-9-]{36}$/i.test(target || '')) throw Error('Missing conversation ID');
if (!process.env.ANTIGRAVITY_LS_ADDRESS) throw Error('Run inside the Antigravity host');
const tool = path.join(process.env.LOCALAPPDATA, 'Programs','antigravity','resources','bin','language_server.exe');
const call = (method, ...args) => spawnSync(tool,['agentapi',method,target,...args],
  { windowsHide:true,encoding:'utf8',timeout:15000 });
const metadata = call('get-conversation-metadata');
if (metadata.status !== 0 || /"error"\s*:\s*"/.test(metadata.stdout)) throw Error('Unable to verify recipient');
fs.mkdirSync(marker,{recursive:true});
const record = path.join(marker, target + '.json');
fs.writeFileSync(record, JSON.stringify({status:'attempted'}), {flag:'wx',mode:0o600});
const sent = call('send-message','[Agent Chat] 这是一次已授权的旧会话连通性测试。请仅回复 AC-WAKE-OK，不要调用工具或修改文件。');
const status = sent.status === 0 && !/"error"\s*:\s*"/.test(sent.stdout) ? 'accepted' : 'unconfirmed';
fs.writeFileSync(record,JSON.stringify({status,exitCode:sent.status,at:new Date().toISOString()}));
console.log(status);

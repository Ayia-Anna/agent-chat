import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const src = path.join(import.meta.dirname,'antigravity-agent-chat');
const base = path.join(os.homedir(),'.gemini','config');
const dest = path.join(base,'plugins','agent-chat-bridge');
if (fs.existsSync(dest)) throw Error('Existing plugin preserved: ' + dest);
const stage = fs.mkdtempSync(path.join(base,'agent-chat-stage-'));
fs.cpSync(src, stage, {recursive:true});
function save(name,value) { fs.writeFileSync(path.join(stage,name),JSON.stringify(value,null,2)); }
const hooks = JSON.parse(fs.readFileSync(path.join(src,'hooks.json'),'utf8'));
const identity = hooks['agent-chat-identity'];
const hookCommand = `"${process.execPath}" "${path.join(dest,'hooks','correlate-hook.mjs')}"`;
identity.PreToolUse[0].hooks[0].command = hookCommand + ' pre-tool';
identity.Stop[0].command = hookCommand + ' stop';
save('hooks.json',hooks);
save('mcp_config.json',{mcpServers:{agent_chat:{command:process.execPath,args:[path.resolve(import.meta.dirname,'../packages/server/src/cli.ts'),'mcp']}}});
const relative = 'sidecars/bridge/sidecar.json';
const config = JSON.parse(fs.readFileSync(path.join(src,relative),'utf8'));
config.command = process.execPath;
config.args = [path.join(dest,'sidecars','bridge','bridge-sidecar.mjs')];
save(relative,config);
fs.mkdirSync(path.dirname(dest),{recursive:true});
fs.renameSync(stage,dest);
console.log('Installed',dest);


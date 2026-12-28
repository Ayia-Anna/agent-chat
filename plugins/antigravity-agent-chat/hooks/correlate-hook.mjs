import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import { localCall } from '../client.mjs';

function unpack(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}
const servers = ['agent_chat', 'agent-chat-bridge_agent_chat'];

function parseTool(p) {
  const tool = p.toolCall ?? p;
  const name = tool.name ?? tool.toolName ?? p.tool_name ?? '';
  let args = unpack(tool.args ?? tool.arguments ?? tool.input ?? tool.toolInput ?? p.tool_input ?? {});
  let toolName = name;
  if (name === 'call_mcp_tool') {
    if (!servers.includes(unpack(args.ServerName))) return;
    toolName = unpack(args.ToolName);
    args = unpack(args.Arguments);
  } else {
    for (const server of servers) {
      for (const prefix of ['mcp_' + server + '_', 'mcp__' + server + '__']) {
        if (name.startsWith(prefix)) toolName = name.slice(prefix.length);
      }
    }
  }
  if (!/^room_(read|reply|ask|members|read_artifact)$/.test(toolName)) return;
  return {toolName,deliveryId:unpack(args?.deliveryId)};
}

// Only identity evidence is written by the pre-tool hook. The MCP process
// must actually receive room_reply before there is a message to recover.
function recordReplyGrant(tool,conversationId) {
  if(tool.toolName!=='room_reply'||!/^del_[a-f0-9]{12}$/.test(tool.deliveryId))return;
  const url=new URL(process.env.AGENT_CHAT_SERVER_URL||'http://127.0.0.1:'+(process.env.AGENT_CHAT_PORT||43120));
  const dir=process.env.AGENT_CHAT_CREDENTIAL_DIR||path.join(os.homedir(),'.agent-chat','private');
  if(url.hostname!=='127.0.0.1'||!fs.existsSync(path.join(dir,'service-'+url.port+'.json')))return;
  const file=path.join(dir,'reply-grant-'+url.port+'-'+tool.deliveryId+'.json');
  const tmp=file+'.'+randomUUID();
  try {
    fs.writeFileSync(tmp,JSON.stringify({conversationId,at:Date.now()}),{mode:0o600,flag:'wx'});
    fs.renameSync(tmp,file);
  }finally{fs.rmSync(tmp,{force:true})}
}

try {
  if (process.argv[2] === 'pre-tool') {
    const p = JSON.parse(fs.readFileSync(0, 'utf8'));
    const tool = parseTool(p);
    if (tool && p.conversationId && (!p.rootConversationId || p.rootConversationId === p.conversationId)) {
      try { recordReplyGrant(tool,p.conversationId); } catch { /* Normal online validation is still available. */ }
      // Re-register identity only. Never re-issue a model request or a write.
      for(const delay of [0,250,500,1000,1500,2000,2500]){
        if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
        const result=await localCall('hook','/v1/internal/hooks/antigravity', {
          modelName:p.modelName,conversationId:p.conversationId, rootConversationId:p.rootConversationId, ...tool,
        }).catch(()=>null);
        if(!result && tool.toolName==='room_reply')break;
        if(result&&result.status!==401&&result.status<500)break;
      }
    }
  }
} catch { /* No evidence is granted if the room service is unavailable. */ }
process.stdout.write('{}');

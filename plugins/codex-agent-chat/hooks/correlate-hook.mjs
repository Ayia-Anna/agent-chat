import fs from 'node:fs';
import { localCall } from '../../antigravity-agent-chat/client.mjs';

// Lifecycle hooks never publish a transcript or authorize a tool. PreToolUse binds
// the actual MCP call to the host session and the requested delivery.
try {
  if (process.argv[2] === 'pre-tool') {
    const p = JSON.parse(fs.readFileSync(0, 'utf8'));
    const toolName = String(p.tool_name ?? '').split('__').pop();
    if (String(p.tool_name ?? '').startsWith('mcp__agent_chat__') && p.session_id && !p.parent_session_id && !p.agent_id && toolName.startsWith('room_')) {
      await localCall('hook','/v1/internal/hooks/codex', {
        conversationId:p.session_id, toolName, deliveryId:p.tool_input?.deliveryId,
      });
    }
  }
} catch { /* Never convert an unverified call into a grant. */ }
process.stdout.write('{}');

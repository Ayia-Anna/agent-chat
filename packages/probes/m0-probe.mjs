/**
 * M0 Isolated Connector Probe Runner (read-only / isolated temp directories).
 * Does NOT read user chat histories, does NOT modify user configs, does NOT call paid LLMs.
 * Generates docs/M0-probe-report.md with reproducible local findings.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const reportPath = path.join(repoRoot, 'docs', 'M0-probe-report.md');

function runCmd(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: opts.timeout ?? 15000,
    env: opts.env ?? process.env,
    windowsHide: true,
    shell: opts.shell ?? false,
  });
  return {
    status: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    error: res.error ? String(res.error) : null,
  };
}

function findCodexBinary() {
  // Check PATH first
  const which = runCmd('where.exe', ['codex']);
  if (which.status === 0 && which.stdout) {
    return which.stdout.split(/\r?\n/)[0].trim();
  }
  // Check WindowsApps OpenAI.Codex Appx package
  const ps = runCmd('powershell.exe', [
    '-NoProfile',
    '-Command',
    "(Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1).InstallLocation",
  ]);
  if (ps.status === 0 && ps.stdout) {
    const candidate = path.join(ps.stdout, 'app', 'resources', 'codex.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function findOpenCodeBinary() {
  const which = runCmd('where.exe', ['opencode']);
  if (which.status === 0 && which.stdout) {
    return which.stdout.split(/\r?\n/)[0].trim();
  }
  const candidate = path.join(
    process.env.LOCALAPPDATA || '',
    'Programs',
    'ai.opencode.desktop',
    'resources',
    'opencode-cli.exe',
  );
  return fs.existsSync(candidate) ? candidate : null;
}

function findAntigravityAgentApi() {
  const candidate = path.join(os.homedir(), '.gemini', 'antigravity', 'bin', 'agentapi.bat');
  return fs.existsSync(candidate) ? candidate : null;
}

function findSimpleBinary(name) {
  const which = runCmd('where.exe', [name]);
  if (which.status === 0 && which.stdout) {
    return which.stdout.split(/\r?\n/)[0].trim();
  }
  return null;
}

async function probeCodex(binPath) {
  const result = {
    found: Boolean(binPath),
    binaryPath: binPath,
    version: null,
    daemonVersion: null,
    queueHelpOk: false,
    appServerHandshakeOk: false,
    threadListEmptyOk: false,
    fakeReadErrorCode: null,
    notes: [],
  };
  if (!binPath) return result;

  const ver = runCmd(binPath, ['--version']);
  result.version = ver.stdout || ver.stderr || null;

  const qHelp = runCmd(binPath, ['queue', '--help']);
  result.queueHelpOk = qHelp.status === 0 && qHelp.stdout.includes('--thread');

  const daemonVer = runCmd(binPath, ['app-server', 'daemon', 'version']);
  result.daemonVersion = daemonVer.status === 0 ? daemonVer.stdout : `exit ${daemonVer.status}: ${daemonVer.stderr.slice(0, 120)}`;

  // Isolated CODEX_HOME stdio app-server handshake
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-m0-codex-'));
  try {
    const child = spawn(binPath, ['app-server', '--stdio'], {
      env: { ...process.env, CODEX_HOME: tmpHome },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = new Map();
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) responses.set(msg.id, msg);
        } catch {}
      }
    });

    const sendRpc = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
    const waitId = (id, ms = 6000) =>
      new Promise((resolve) => {
        const start = Date.now();
        const timer = setInterval(() => {
          if (responses.has(id)) {
            clearInterval(timer);
            resolve(responses.get(id));
          } else if (Date.now() - start > ms) {
            clearInterval(timer);
            resolve(null);
          }
        }, 50);
      });

    sendRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'agent-chat-m0-probe', version: '0.1.0' },
        capabilities: {},
      },
    });
    const initRes = await waitId(1);
    if (initRes && !initRes.error) {
      result.appServerHandshakeOk = true;
      sendRpc({ jsonrpc: '2.0', method: 'initialized', params: {} });

      sendRpc({ jsonrpc: '2.0', id: 2, method: 'thread/list', params: {} });
      const listRes = await waitId(2);
      result.threadListEmptyOk = Boolean(listRes && !listRes.error);

      sendRpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'thread/read',
        params: { threadId: '00000000-0000-0000-0000-000000000000' },
      });
      const readRes = await waitId(3);
      if (readRes?.error) {
        result.fakeReadErrorCode = `${readRes.error.code} ${readRes.error.message}`;
      }
    } else {
      result.notes.push(`initialize failed: ${JSON.stringify(initRes)}`);
    }

    if (child.pid) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    }
    await new Promise((r) => setTimeout(r, 400));
  } finally {
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore transient Windows SQLite lock on temp dir cleanup
    }
  }
  return result;
}

async function probeAntigravity(agentApiBat) {
  const result = {
    found: Boolean(agentApiBat),
    binaryPath: agentApiBat,
    helpSubcommands: [],
    sendMessageHelpOk: false,
    conversationServiceEnvPresent: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN),
    agyInPath: Boolean(findSimpleBinary('agy')),
    notes: [],
  };
  if (agentApiBat) {
    const h = runCmd('cmd.exe', ['/c', agentApiBat, '--help']);
    const out = `${h.stdout}\n${h.stderr}`;
    for (const sub of ['send-message', 'new-conversation', 'get-conversation-metadata']) {
      if (out.includes(sub)) result.helpSubcommands.push(sub);
    }
    const sm = runCmd('cmd.exe', ['/c', agentApiBat, 'send-message', '--help']);
    result.sendMessageHelpOk = sm.status === 0 || sm.stdout.includes('send-message');
  }
  return result;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function httpJson(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
        timeout: 8000,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, text: data });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function probeOpenCode(binPath) {
  const result = {
    found: Boolean(binPath),
    binaryPath: binPath,
    version: null,
    pairHelpOk: false,
    acpHelpOk: false,
    isolatedServerOk: false,
    idempotentQueueOk: false,
    notes: [],
  };
  if (!binPath) return result;

  const ver = runCmd(binPath, ['--version']);
  result.version = ver.stdout || ver.stderr || null;
  result.pairHelpOk = runCmd(binPath, ['pair', '--help']).status === 0;
  result.acpHelpOk = runCmd(binPath, ['acp', '--help']).status === 0;

  // Isolated standalone OpenCode v2 server contract check
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-m0-opencode-'));
  const port = await getFreePort();
  const child = spawn(binPath, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
    env: {
      ...process.env,
      XDG_DATA_HOME: path.join(tmpData, 'data'),
      XDG_CONFIG_HOME: path.join(tmpData, 'config'),
      XDG_STATE_HOME: path.join(tmpData, 'state'),
      XDG_CACHE_HOME: path.join(tmpData, 'cache'),
      OPENCODE_DB: path.join(tmpData, 'opencode.db'),
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    // Poll /api/info up to 8s
    let ready = false;
    for (let i = 0; i < 32; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const info = await httpJson(port, 'GET', '/api/info');
        if (info.status === 200) {
          ready = true;
          result.isolatedServerOk = true;
          break;
        }
      } catch {}
    }

    if (ready) {
      const created = await httpJson(port, 'POST', '/api/session', { title: 'm0-probe-session' });
      const sid = created.json?.id ?? created.json?.data?.id;
      if (sid) {
        const body = {
          id: 'msg_m0_dedup_01',
          text: 'isolated offline queue contract probe',
          metadata: { probe: 'm0' },
          delivery: 'queue',
          resume: false,
        };
        const p1 = await httpJson(port, 'POST', `/api/session/${sid}/prompt`, body);
        const p2 = await httpJson(port, 'POST', `/api/session/${sid}/prompt`, body);
        const inbox = await httpJson(port, 'GET', `/api/session/${sid}/inbox`);
        const items = Array.isArray(inbox.json)
          ? inbox.json
          : Array.isArray(inbox.json?.data)
            ? inbox.json.data
            : [];
        const matching = items.filter((it) => it.id === 'msg_m0_dedup_01');
        result.idempotentQueueOk =
          (p1.status === 200 || p1.status === 201 || p1.status === 202) &&
          (p2.status === 200 || p2.status === 201 || p2.status === 202) &&
          matching.length === 1;
        result.notes.push(
          `session=${sid}, p1=${p1.status}, p2=${p2.status}, inbox_matches=${matching.length}`,
        );
      } else {
        result.notes.push(`POST /api/session unexpected shape: ${JSON.stringify(created)}`);
      }
    } else {
      result.notes.push('standalone serve did not answer /api/info within 8s');
    }
  } finally {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    await new Promise((r) => setTimeout(r, 300));
    try {
      fs.rmSync(tmpData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore transient Windows file lock on temp dir cleanup
    }
  }

  return result;
}

async function main() {
  const startedAt = new Date().toISOString();
  const codex = await probeCodex(findCodexBinary());
  const antigravity = await probeAntigravity(findAntigravityAgentApi());
  const opencode = await probeOpenCode(findOpenCodeBinary());
  const dsh = findSimpleBinary('dsh');
  const kimi = findSimpleBinary('kimi');

  const md = `# M0 本机隔离探测报告

生成时间：\`${startedAt}\`  
环境：Windows (${os.release()}) · Node \`${process.version}\`  
边界声明：全部探测均在只读或独立临时目录执行，未读取用户真实对话历史、未改动现有配置、未触发模型调用。

## 探测结果汇总

| 产品 | 状态 | 版本 / 入口 | 关键验证结果 |
|---|---|---|---|
| Codex | ${codex.found ? '已发现' : '未发现'} | \`${codex.version ?? '-'}\` | App Server stdio 握手: ${codex.appServerHandshakeOk ? '通过' : '未通过'}；\`queue --thread\`: ${codex.queueHelpOk ? '支持' : '未确认'}；空列表: ${codex.threadListEmptyOk ? '通过' : '未通过'}；虚构 ID \`thread/read\`: \`${codex.fakeReadErrorCode ?? '-'}\` |
| Antigravity | ${antigravity.found ? '已发现' : '未发现'} | \`agentapi.bat\` / \`agy\`(${antigravity.agyInPath ? '在 PATH' : '不在 PATH'}) | 子命令: ${antigravity.helpSubcommands.join(', ') || '无'}；\`send-message --help\`: ${antigravity.sendMessageHelpOk ? '通过' : '未通过'}；当前环境 \`ConversationService\` 环境变量: ${antigravity.conversationServiceEnvPresent ? '已注入' : '未注入（仅宿主运行时注入）'} |
| OpenCode | ${opencode.found ? '已发现' : '未发现'} | \`${opencode.version ?? '-'}\` | \`pair --help\`: ${opencode.pairHelpOk ? '通过' : '未通过'}；\`acp --help\`: ${opencode.acpHelpOk ? '通过' : '未通过'}；独立服务: ${opencode.isolatedServerOk ? '通过' : '未通过'}；同 ID 入队去重 (\`resume:false\`): ${opencode.idempotentQueueOk ? '通过' : '未通过'} |
| DeepSeek Harness | ${dsh ? '已发现' : '未安装（M4）'} | \`${dsh ?? '-'}\` | 待 M4 安装 \`dsh\` 后执行 ACP 实测 |
| Kimi Code | ${kimi ? '已发现' : '未安装（M4）'} | \`${kimi ?? '-'}\` | 待 M4 安装 \`kimi\`（Windows 需 Git Bash）后执行 ACP 实测 |

## 详细记录

- **Codex 路径**：\`${codex.binaryPath ?? '未找到'}\`
  - \`app-server daemon version\`: \`${codex.daemonVersion ?? '-'}\`
  - Notes: ${codex.notes.join('; ') || '无'}
- **Antigravity 路径**：\`${antigravity.binaryPath ?? '未找到'}\`
  - Notes: ${antigravity.notes.join('; ') || '无'}
- **OpenCode 路径**：\`${opencode.binaryPath ?? '未找到'}\`
  - Notes: ${opencode.notes.join('; ') || '无'}
`;

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, md, 'utf8');
  console.log(JSON.stringify({ codex, antigravity, opencode, dsh: Boolean(dsh), kimi: Boolean(kimi), reportPath }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

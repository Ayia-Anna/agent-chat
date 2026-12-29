// A private read-only app-server normally exits on stdin EOF. Keep its pipes
// alive just long enough to persist an already-started turn if our HTTP host dies.
// No credentials, DB access, new submissions or retries in this process.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const child = spawn(process.argv[2], ['app-server', '--stdio'], {
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});
let orphan = false,
  closing = false,
  requestId,
  turnId,
  threadId,
  timer;
function shutdown() {
  if (closing) return;
  closing = true;
  clearTimeout(timer);
  child.stdin.end();
  setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    if (process.platform !== 'win32') {
      child.kill('SIGKILL');
      return;
    }
    const kill = spawn(
      process.env.SystemRoot + '\\System32\\taskkill.exe',
      ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore' },
    );
    kill.on('error', () => child.kill());
  }, 1500).unref();
}
function disconnect() {
  if (orphan) return;
  orphan = true;
  if (requestId === undefined || closing) shutdown();
  else timer = setTimeout(shutdown, 100000);
}
function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}
process.stdin.once('end', disconnect);
process.stdin.on('error', disconnect);
process.stdout.on('error', disconnect);
child.stdin.on('error', () => {});
child.on('error', () => process.exit(1));
// Forward diagnostics only while the parent is listening. Continue draining
// stderr after disconnect so a live read-only job cannot fail on a closed pipe.
process.stderr.on('error', () => {});
child.stderr.on('error', () => {});
child.stderr.on('data', (chunk) => {
  if (!orphan && process.stderr.writable) process.stderr.write(chunk);
});
child.once('close', (code) => process.exit(code ?? 1));
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  if (orphan) return;
  const msg = parse(line);
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  if (msg.method === 'turn/start') {
    requestId = msg.id;
    threadId = msg.params?.threadId;
    turnId = undefined;
  }
  child.stdin.write(line + '\n');
});
createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
  if (!orphan) process.stdout.write(line + '\n');
  if (requestId === undefined) return;
  const msg = parse(line);
  if (!msg) return;
  if (msg.id === requestId && !msg.method) {
    if (!msg.error && msg.result?.turn?.id) {
      turnId = msg.result.turn.id;
      return;
    }
  } else if (
    msg.method !== 'turn/completed' ||
    (threadId && threadId !== msg.params?.threadId) ||
    (turnId && turnId !== msg.params?.turn?.id)
  )
    return;
  requestId = undefined;
  if (orphan) shutdown();
});

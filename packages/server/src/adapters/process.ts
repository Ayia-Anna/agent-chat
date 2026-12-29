import { processErrors, type ProcessContext } from './process-errors.ts';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/** No shell expansion, no console window, bounded runtime and captured output. */
export function runTool(file: string, args: string[], timeout = 6000) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      file,
      args,
      { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) =>
        resolve({
          status: !err ? 0 : typeof err.code === 'number' ? err.code : null,
          stdout: stdout.trim(),
          stderr: stderr.trim() || err?.message || '',
        }),
    );
    child.stdin?.end();
  });
}

type Json = Record<string, unknown>;

// Own only the process launched here. Never terminate a shared desktop server.
export function openDiscovery(
  file: string,
  args: string[],
  options: ProcessContext & {
    observe?: (msg: Json) => void;
    request?: (msg: Json) => Promise<Json | undefined>;
    frameLimit?: number;
    permission?: (params: Json) => Promise<string | undefined>;
    ipc?: (message: unknown, reply: (message: Json) => void) => void;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  const { env = process.env, frameLimit = 4 * 1024 * 1024, observe, permission } = options;
  // The IPC overload loses type inference for the three explicitly piped streams.
  const child = spawn(file, args, {
    env,
    windowsHide: true,
    stdio: options.ipc ? ['pipe', 'pipe', 'pipe', 'ipc'] : 'pipe',
  }) as ChildProcessWithoutNullStreams;
  if (options.ipc)
    child.on('message', (message) =>
      options.ipc?.(message, (reply) => {
        if (!ended && child.connected) child.send(reply, () => {});
      }),
    );
  const errors = processErrors(env, options);
  child.stderr.on('data', errors.append);
  child.stderr.on('error', () => {});
  const pending = new Map<number, (msg: Json | null) => void>();
  let ended = false,
    length = 0;
  const chunks: string[] = [];
  function finish() {
    ended = true;
    for (const resolve of pending.values()) resolve(null);
  }
  function fail(reason: 'pipe' | 'spawn' | 'frame_limit') {
    if (!ended) errors.record(reason);
    finish();
  }
  child.on('error', () => fail('spawn'));
  child.once('close', (code) => {
    if (!ended && (code !== 0 || pending.size)) errors.record('exit', code);
    finish();
  });
  child.stdin.on('error', () => fail('pipe'));
  child.stdout.on('error', () => fail('pipe'));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text: string) => {
    if (ended) return;
    const parts = text.split('\n');
    for (let i = 0; i < parts.length; i++) {
      length += parts[i].length;
      if (length > frameLimit) return fail('frame_limit');
      chunks.push(parts[i]);
      if (i === parts.length - 1) break;
      const line = chunks.join('');
      chunks.length = 0;
      length = 0;
      try {
        const msg = JSON.parse(line);
        if (msg?.method && msg.id !== undefined) {
          // Only a bound active prompt can request an explicit, one-use decision.
          if (permission && msg.method === 'session/request_permission') {
            void permission(msg.params)
              .catch(() => undefined)
              .then((optionId) =>
                send({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
                  },
                }),
              );
            continue;
          }
          if (options.request) {
            void options.request(msg).then(
              (result) =>
                send({
                  jsonrpc: '2.0',
                  id: msg.id,
                  ...(result === undefined
                    ? { error: { code: -32601, message: 'Unsupported' } }
                    : { result }),
                }),
              () => send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Request failed' } }),
            );
            continue;
          }
          send({
            jsonrpc: '2.0',
            id: msg.id,
            ...(msg.method === 'session/request_permission'
              ? { result: { outcome: { outcome: 'cancelled' } } }
              : { error: { code: -32601, message: 'Unsupported' } }),
          });
          continue;
        }
        observe?.(msg);
        if (!msg?.method && typeof msg?.id === 'number') pending.get(msg.id)?.(msg);
      } catch {
        /* Ignore non-protocol log lines. */
      }
    }
  });
  function send(msg: Json) {
    if (!ended && child.stdin.writable) child.stdin.write(JSON.stringify(msg) + '\n');
  }
  function wait(id: number, ms = 6000) {
    return new Promise<Json | null>((resolve) => {
      if (ended) return resolve(null);
      const timeout = ms
        ? setTimeout(() => {
            errors.record('timeout');
            done(null);
          }, ms)
        : undefined;
      function done(result: Json | null) {
        clearTimeout(timeout);
        pending.delete(id);
        resolve(result);
      }
      pending.set(id, done);
    });
  }
  async function close(graceMs = 0) {
    finish();
    child.stdin.end();
    if (graceMs && child.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, graceMs);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32') {
      const result = await runTool('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], 3000);
      if (result.status === 0) return;
    }
    child.kill();
  }
  return { send, wait, close, usable: () => !ended && child.exitCode === null && child.signalCode === null };
}

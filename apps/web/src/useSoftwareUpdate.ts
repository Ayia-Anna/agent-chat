import { useEffect, useState } from 'react';
import type { SoftwareUpdate } from '@agent-chat/shared';
import { apiFetch } from './api';

export const steps = {
  checking:'正在检查 GitHub…', queued:'等待桌面端接收…',
  downloading:'正在下载并验证签名…', applying:'正在备份并重启…',
  idle:'', failed:'',
};

export function useSoftwareUpdate() {
  const [state, setState] = useState<SoftwareUpdate>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [restarted, setRestarted] = useState(false);
  const phase = state?.phase ?? 'idle';
  const busy = sending || !!steps[phase];

  useEffect(() => {
    if (sending) return;
    const controller = new AbortController();
    const { signal } = controller;
    const pending = !!steps[phase];
    const started = Date.now();
    let timer: number;
    let running = false;
    async function poll() {
      if (running || signal.aborted) return;
      running = true;
      window.clearTimeout(timer);
      try {
        // The server shares GitHub checks across windows and the tray.
        const next = await apiFetch<SoftwareUpdate>('/v1/updates', pending ? { signal } : {
          signal, method:'POST', body: JSON.stringify({ action:'auto-check' }),
        });
        if (signal.aborted) return;
        if (state && next.current !== state.current) setRestarted(true);
        else if (phase === 'applying' && !next.latest) setError('工作台已重新连接，版本未变，请重新检查更新。');
        else setError('');
        setState(next);
      } catch {
        if (signal.aborted) return;
        if (!pending || Date.now() - started >= 150000)
          setError('暂时无法连接本地服务，请稍后重试。');
        timer = window.setTimeout(poll, pending ? 1500 : 30000);
      } finally { running = false; }
    }
    function resume() {
      if (!document.hidden) void poll();
    }
    timer = window.setTimeout(poll, pending ? 1000 : state ? 5 * 60_000 : 0);
    document.addEventListener('visibilitychange', resume);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      document.removeEventListener('visibilitychange', resume);
    };
  }, [state, phase, sending]);

  async function request(action:'check'|'install') {
    if (busy) return;
    setError('');
    setSending(true);
    try {
      setState(await apiFetch<SoftwareUpdate>('/v1/updates',{
        method:'POST', body: JSON.stringify({action,version:action==='install' ? state?.latest : undefined}),
      }));
    } catch(e) {
      setError((e as Error).message);
      // A stale release may have changed during the server's pre-install check.
      if (action === 'install') {
        try { setState(await apiFetch<SoftwareUpdate>('/v1/updates')); } catch { /* keep the request error */ }
      }
    } finally { setSending(false); }
  }

  return { state, phase, restarted, sending, busy, error, request };
}

export type SoftwareUpdates = ReturnType<typeof useSoftwareUpdate>;

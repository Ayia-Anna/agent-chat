import { useEffect, useState } from 'react';
import type { InteractionRecord } from '@agent-chat/shared';
import { api } from '../api';

interface Snapshot {
  roomId: string;
  signal: number;
  revision: number;
  items: InteractionRecord[];
}

export function useRoomInteractions(roomId: string, signal: number, timelineSignal: number) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [revision, setRevision] = useState(0);
  const [error, report] = useState('');
  const data = snapshot?.roomId === roomId ? snapshot : undefined;
  const items = data?.items ?? [];

  useEffect(() => setSnapshot(undefined), [roomId]);

  useEffect(() => {
    report('');
    if (!roomId) return;
    // Once there are prompts, also check them on timeline changes such as a cancelled
    // delivery. Rooms without prompts only query on entry, reconnect or a prompt event.
    if (data?.signal === signal && data.revision === revision && !data.items.length) return;
    const controller = new AbortController();
    api.roomInteractions(roomId, controller.signal).then(
      ({ interactions }) => {
        if (!controller.signal.aborted) setSnapshot({ roomId, signal, revision, items: interactions });
      },
      (err) => {
        if (!controller.signal.aborted) report(err.message || '读取待处理请求失败');
      },
    );
    return () => controller.abort();
  }, [roomId, signal, revision, timelineSignal]);

  function refresh(answeredId?: string) {
    if (answeredId) setSnapshot((s) => s && { ...s, items: s.items.filter((i) => i.id !== answeredId) });
    setRevision((n) => n + 1);
  }
  return { items, refresh, error };
}

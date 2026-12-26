import { useEffect, useState, useRef } from 'react';
import { type MessageRecord, type RoomMemberRecord, type RoomRecord } from '@agent-chat/shared';
import { api, type RoomWithMembers } from '../api';
export function useRoomTimeline(
  activeRoomId: string,
  refreshSignal: number,
  highlightMessageId: string | null,
  onClearHighlight: () => void,
  snapshot?: RoomWithMembers,
) {
  const [failure, setFailure] = useState<string | null>(null);
  const [room, setRoom] = useState<RoomRecord | null>(null);
  const [members, setMembers] = useState<RoomMemberRecord[]>([]);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [unreadBelow, setUnreadBelow] = useState(0);
  const msgRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const listRef = useRef<HTMLDivElement | null>(null);
  const windowRef = useRef<MessageRecord[]>([]);
  const historyRef = useRef(false);
  const [latest, setLatest] = useState(0);
  const requestRef = useRef<URLSearchParams | null>(null);
  const [navigation, navigate] = useState(0);
  function go(query: Record<string, string>) {
    requestRef.current = new URLSearchParams(query);
    navigate((n) => n + 1);
  }
  const forceScrollBottomRef = useRef(false);
  useEffect(() => {
    windowRef.current = [];
    historyRef.current = false;
    requestRef.current = null;
    setLatest(0);
    setUnreadBelow(0);
    setRoom(null);
    setMembers([]);
    setMessages([]);
    setFailure(null);
  }, [activeRoomId]);

  // The SSE refresh already fetches the room list and counters. A settled
  // historical page needs neither the latest messages nor delivery updates.
  useEffect(() => {
    if (!historyRef.current || !snapshot || snapshot.id !== activeRoomId) return;
    setLatest((n) => Math.max(n, snapshot.messageCount));
    setRoom(snapshot);
    setMembers(snapshot.members);
  }, [snapshot, activeRoomId]);
  useEffect(() => {
    if (!activeRoomId) return;
    const controller = new AbortController();
    const currentPage = windowRef.current;
    const anchor = highlightMessageId && !currentPage.some((m) => m.id === highlightMessageId);
    const request = anchor ? new URLSearchParams({ aroundId: highlightMessageId }) : requestRef.current;
    const delta = !request && currentPage.length > 0;
    const query = new URLSearchParams(request ?? undefined);
    query.set('limit', '50');
    if (delta) {
      query.set('afterSeq', String(historyRef.current ? Number.MAX_SAFE_INTEGER : currentPage.at(-1)!.seq));
      const watch = currentPage.filter((m) =>
        m.deliveries?.some((d) => !['failed', 'cancelled', 'published'].includes(d.state)),
      );
      if (historyRef.current && !watch.length) return;
      if (watch.length) query.set('watch', watch.map((m) => m.id).join(','));
    }
    api
      .getRoomMessages(activeRoomId, '?' + query, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setFailure(null);
        setRoom(res.room);
        setMembers(res.members);
        const el = listRef.current;
        const follow =
          !delta ||
          forceScrollBottomRef.current ||
          !el ||
          el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        let next = res.messages;
        if (delta) {
          const published = new Set(res.messages.map((m) => m.sourceDeliveryId).filter(Boolean));
          const updated = currentPage.map((m) => {
            const deliveries = res.deliveryUpdates[m.id] ?? m.deliveries;
            if (deliveries?.some((d) => published.has(d.id) && d.state !== 'published')) {
              return {
                ...m,
                deliveries: deliveries.map((d) =>
                  published.has(d.id) ? { ...d, state: 'published' as const, errorText: null } : d,
                ),
              };
            }
            return deliveries === m.deliveries ? m : { ...m, deliveries };
          });
          next = [...updated, ...res.messages].slice(-100);
        }
        requestRef.current = null;
        windowRef.current = next;
        historyRef.current = (next.at(-1)?.seq ?? 0) < res.latestSeq;
        setLatest(res.latestSeq);
        setMessages(next);
        if (follow) {
          setUnreadBelow(0);
          forceScrollBottomRef.current = false;
          requestAnimationFrame(() => {
            if (controller.signal.aborted || !el || highlightMessageId) return;
            if (request?.has('aroundId'))
              msgRefs.current[request.get('aroundId')!]?.scrollIntoView({ block: 'center' });
            else if (request || res.messages.length)
              el.scrollTop = request?.has('afterSeq') ? 0 : el.scrollHeight;
          });
        } else if (res.messages.length) setUnreadBelow((n) => n + res.messages.length);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setFailure(err.message || '读取消息失败');
      });
    return () => {
      controller.abort();
    };
  }, [activeRoomId, refreshSignal, navigation, highlightMessageId]);

  useEffect(() => {
    if (!highlightMessageId) return;
    const el = msgRefs.current[highlightMessageId];
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const t = setTimeout(onClearHighlight, 2400);
      return () => clearTimeout(t);
    }
  }, [highlightMessageId, messages, onClearHighlight]);

  function followSend() {
    forceScrollBottomRef.current = true;
    if (historyRef.current) go({});
  }
  return {
    room,
    members,
    messages,
    highlightMessageId,
    unreadBelow,
    setUnreadBelow,
    msgRefs,
    listRef,
    latest,
    go,
    followSend,
    failure,
  };
}
export type Timeline = ReturnType<typeof useRoomTimeline>;

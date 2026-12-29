import { useEffect, useId, useRef, useState } from 'react';
import type { DeliveryRecord, RoomMemberRecord, RoomRecord } from '@agent-chat/shared';
import { api } from '../api';
import { deliveryFeedback } from './chatLabels';
import { Icon } from './Icon';

type Props = {
  items: DeliveryRecord[];
  seats: Map<string, RoomMemberRecord>;
  room: RoomRecord | null;
  changed: () => void;
};

function feedback(d: DeliveryRecord) {
  if (d.review === 'adopted') return { label: '已收录', title: '房主已将这条回复收录到群聊。' };
  if (d.review === 'closed' && d.reasonCode !== 'owner_closed')
    return { label: '已核对', title: '房主已核对原会话。' };
  if (d.review === 'check' && d.candidateText)
    return { label: '有待核对的回复', title: '展开查看未自动发布的回复。' };
  if (d.state === 'unknown_submit' && !d.recipientRead) {
    if (
      (d.targetProduct === 'codex' && d.nativeRequestId === 'agent-chat-' + d.id) ||
      (d.targetProduct === 'opencode' && d.nativeRequestId === 'msg_' + d.id)
    )
      return { label: '等待同步', title: '正在自动核对原会话。确认后会更新状态或收取最终回复，无需重发。' };
    if (d.targetProduct === 'kimi-code' || d.targetProduct === 'deepseek-harness')
      return {
        label: '回传中断',
        title:
          d.errorText && d.reasonCode !== 'crash_recovered'
            ? d.errorText
            : '原会话连接已中断，未收到完整回复。请核对原会话，未重发。',
      };
  }
  return deliveryFeedback(d.state, d.errorText, d.recipientRead, d.reasonCode);
}

export function DeliveryBar({ items, seats, room, changed }: Props) {
  const [selected, select] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const panel = useId();
  const name = (d: DeliveryRecord) =>
    d.targetDisplayName ?? seats.get(d.targetMemberId)?.displayName ?? '原成员';
  const actionable = (d: DeliveryRecord) => d.review === 'waiting' || d.review === 'check';
  const current = items.find((d) => d.id === selected && actionable(d));
  const retryable = (d: DeliveryRecord) =>
    room?.mode === 'live' &&
    room.status === 'active' &&
    d.targetProduct === 'antigravity' &&
    d.state === 'accepted' &&
    !d.recipientRead &&
    d.nativeRequestId === d.id;

  useEffect(() => {
    if (!selected) return;
    if (!current) {
      select('');
      return;
    }
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) select('');
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [selected, current?.id]);

  return (
    <div
      className="delivery-bar"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && current) {
          root.current?.querySelector<HTMLButtonElement>('[aria-expanded=true]')?.focus();
          select('');
        }
      }}
    >
      {items.map((d) => {
        const status = feedback(d);
        const text = '@' + name(d) + ' · ' + status.label;
        const cls = 'del-chip ' + (d.review === 'adopted' || d.review === 'closed' ? d.review : d.state);
        if (!actionable(d))
          return (
            <span key={d.id} className={cls} title={status.title}>
              {text}
            </span>
          );
        const open = current?.id === d.id;
        return (
          <button
            type="button"
            className={cls}
            key={d.id}
            aria-expanded={open}
            aria-controls={open ? panel : undefined}
            title={retryable(d) ? '通知已发给 Antigravity，尚未收到回复。' : status.title || '查看处理选项'}
            onClick={() => select(open ? '' : d.id)}
          >
            <span>{text}</span>
            <Icon name="down" size={13} />
          </button>
        );
      })}
      {current && (
        <DeliveryPanel
          key={current.id}
          id={panel}
          item={current}
          name={name(current)}
          retryable={retryable(current)}
          changed={changed}
          close={() => select('')}
        />
      )}
    </div>
  );
}

function DeliveryPanel({
  id,
  item,
  name,
  retryable,
  changed,
  close,
}: {
  id: string;
  item: DeliveryRecord;
  name: string;
  retryable: boolean;
  changed: () => void;
  close: () => void;
}) {
  const area = useRef<HTMLDivElement>(null);
  const [error, report] = useState('');
  const [busy, lock] = useState(false);
  useEffect(() => {
    area.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  const waiting = item.review === 'waiting';
  const candidate = !waiting && item.candidateText;
  const detail = retryable
    ? '原会话还没读取消息。只有在通知遗漏时才需要再次通知。'
    : candidate
      ? '以下文字尚未发布。收录后会以房主身份发给原消息的可见成员，不会再次派单。'
      : feedback(item).title || (waiting ? '正在等待原会话回复。' : '请先核对原会话，避免重复发送。');

  async function act(action: 'close' | 'adopt' | 'retry') {
    if (busy) return;
    const prompt =
      action === 'retry'
        ? '再次通知 ' + name + ' 读取这条消息？不重复扣除群发言额度，可能产生模型费用。'
        : action === 'adopt'
          ? '将这段文字以房主身份收录到群聊？'
          : waiting
            ? '结束等待 ' + name + ' 的回复？原会话可能仍在运行，后续回复不会自动发到群里。'
            : '确认已核对 ' +
              name +
              ' 的原会话？' +
              (candidate ? '之后不能再收录这段文字。' : '后续回复不会自动发到群里。');
    if (!window.confirm(prompt)) return;
    lock(true);
    report('');
    try {
      if (action === 'retry') await api.retryNotice(item.id, item.attemptCount);
      else await api.reviewDelivery(item, action);
      close();
    } catch (e) {
      report((e as Error).message);
    } finally {
      lock(false);
      changed();
    }
  }

  return (
    <div className="delivery-panel" role="region" aria-label={name + ' 的消息状态'} ref={area} id={id}>
      <p>{detail}</p>
      {candidate && <pre>{candidate}</pre>}
      {error && <p role="alert">{error}</p>}
      <div>
        <button type="button" disabled={busy} onClick={() => act('close')}>
          {waiting ? '结束等待' : '标记已核对'}
        </button>
        {retryable && (
          <button type="button" disabled={busy} aria-label={'再次通知 ' + name} onClick={() => act('retry')}>
            再次通知
          </button>
        )}
        {candidate && (
          <button type="button" disabled={busy} onClick={() => act('adopt')}>
            收录文本
          </button>
        )}
      </div>
    </div>
  );
}

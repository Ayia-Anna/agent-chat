import { useEffect, useId, useRef, useState } from 'react';
import type {
  DeliveryRecord,
  InteractionRecord,
  RoomMemberRecord,
  RoomRecord,
  SpeakerReservation,
} from '@agent-chat/shared';
import { canRetryCodex } from '@agent-chat/shared';
import { api } from '../api';
import { deliveryFeedback } from './chatLabels';
import { Icon } from './Icon';
import { interactionLabel } from './InteractionCard';

type Props = {
  items: DeliveryRecord[];
  reservations?: SpeakerReservation[];
  seats: Map<string, RoomMemberRecord>;
  room: RoomRecord | null;
  interactions?: InteractionRecord[];
  changed: () => void;
};

function deliveryStatus(d: DeliveryRecord, interaction?: InteractionRecord) {
  if (d.awaitingNativeExit)
    return {
      label: '等待原会话结束',
      title: '已结束等待这条回复。原会话可能仍在运行，队列将在它结束后自动继续。',
    };
  if (interaction)
    return {
      label: interactionLabel(interaction),
      title: interaction.kind === 'external' ? '请前往原会话处理。' : '请在这条消息下方回应。',
    };
  if (d.review === 'adopted') return { label: '已收录', title: '房主已将这条回复收录到群聊。' };
  if (d.review === 'closed' && d.reasonCode !== 'owner_closed')
    return { label: '已核对', title: '房主已核对原会话。' };
  if (d.review === 'check' && d.candidateText)
    return { label: '有待核对的回复', title: '展开查看未自动发布的回复。' };
  if (canRetryCodex(d) && !d.reasonCode)
    return { label: '未发送', title: d.errorText || '原对话尚未收到消息。' };
  if (d.state === 'unknown_submit' && !d.recipientRead) {
    if (
      (d.targetProduct === 'codex' &&
        (d.nativeRequestId === 'agent-chat-' + d.id ||
          d.nativeRequestId?.startsWith('agent-chat-' + d.id + ':answer:'))) ||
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
  const result = deliveryFeedback(d.state, d.errorText, d.recipientRead, d.reasonCode);
  return d.blockedBy ? { ...result, title: d.blockedBy } : result;
}

function feedback(d: DeliveryRecord, interaction?: InteractionRecord) {
  const status = deliveryStatus(d, interaction);
  if (d.pendingForks)
    return { ...status, title: (status.title || '') + ' 尚未接管的 Codex 分支 ' + d.pendingForks };
  if (!d.codexBranch) return status;
  return {
    label: '可写分支 · ' + status.label,
    title: '已在原项目的可写对话分支继续，原会话保留。' + (status.title || ''),
  };
}

export function DeliveryBar({ items, reservations, seats, room, interactions, changed }: Props) {
  // Real deliveries keep their original actions. Fill gaps in mention order
  // only while a speaker has no delivery of their own.
  const speakers: (DeliveryRecord | SpeakerReservation)[] = [...items];
  for (const seat of reservations ?? []) {
    if (!items.some((d) => d.targetMemberId === seat.memberId)) speakers.splice(seat.order, 0, seat);
  }
  const [selected, select] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const panel = useId();
  const name = (d: DeliveryRecord) =>
    d.targetDisplayName ?? seats.get(d.targetMemberId)?.displayName ?? '原成员';
  const actionable = (d: DeliveryRecord) =>
    d.awaitingNativeExit === 'host' || d.review === 'waiting' || d.review === 'check';
  const current = items.find((d) => d.id === selected && actionable(d));
  const prompt = (d: DeliveryRecord) => interactions?.find((i) => i.deliveryId === d.id);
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
      {speakers.map((d) => {
        if ('order' in d) {
          if (d.status === 'budget_exhausted')
            return (
              <span
                key={d.memberId}
                className="del-chip released"
                title="群聊或管理员派单额度不足，本次没有发送。补充额度或调整派单上限后可重新点名。"
              >
                @{d.displayName} · 额度不足
              </span>
            );
          const released = d.status === 'released';
          const paused = room?.status === 'paused' || seats.get(d.memberId)?.paused;
          const title = released
            ? '本轮已取消该成员的发言安排，消息未发送。'
            : paused
              ? '已暂停，消息尚未发送。'
              : '按点名顺序依次发言。前面的成员处理完后，才会向该成员发送消息。';
          return (
            <span key={d.memberId} className={'del-chip ' + d.status} title={title}>
              @{d.displayName} · {released ? '未投递' : paused ? '已暂停' : '等待发言'}
            </span>
          );
        }
        const question = prompt(d);
        const status = feedback(d, question);
        const text = '@' + name(d) + ' · ' + status.label;
        const cls =
          'del-chip ' +
          (d.review === 'adopted' || d.review === 'closed'
            ? d.review
            : d.reasonCode === 'passed'
              ? 'passed'
              : d.state);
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
            className={question ? cls + ' awaiting-input' : cls}
            key={d.id}
            aria-expanded={open}
            aria-controls={open ? panel : undefined}
            title={
              retryable(d) && !question
                ? '通知已发给 Antigravity，尚未收到回复。'
                : status.title || '查看处理选项'
            }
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
          interaction={prompt(current)}
          retryable={retryable(current) && !prompt(current)}
          recheck={
            room?.mode === 'live' && room.status === 'active' && !seats.get(current.targetMemberId)?.paused
          }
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
  interaction,
  recheck,
  retryable,
  changed,
  close,
}: {
  id: string;
  item: DeliveryRecord;
  name: string;
  interaction?: InteractionRecord;
  recheck: boolean;
  retryable: boolean;
  changed: () => void;
  close: () => void;
}) {
  const area = useRef<HTMLDivElement>(null);
  const [error, report] = useState('');
  const [busy, lock] = useState(false);
  const [check, setCheck] = useState('');
  useEffect(() => {
    area.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  const unsent = canRetryCodex(item);
  const waiting = item.review === 'waiting';
  const candidate = !waiting && !item.awaitingNativeExit && item.candidateText;
  const detail = retryable
    ? '原会话还没读取消息。只有在通知遗漏时才需要再次通知。'
    : candidate
      ? '以下文字尚未发布。收录后会以房主身份发给原消息的可见成员，不会再次派单。'
      : feedback(item, interaction).title ||
        (waiting ? '正在等待原会话回复。' : '请先核对原会话，避免重复发送。');

  async function checkReply() {
    if (busy) return;
    lock(true);
    report('');
    setCheck('');
    try {
      if (unsent) {
        await api.retrySubmit(item.id, item.updatedAt);
        close();
      } else {
        const result = await api.recheckReply(item.id);
        setCheck(result.detail);
      }
      changed();
    } catch (e) {
      report((e as Error).message);
    } finally {
      lock(false);
    }
  }

  async function act(action: 'close' | 'adopt' | 'retry' | 'release') {
    if (busy) return;
    const prompt =
      action === 'release'
        ? '确认原会话已结束？继续队列后，仍在执行的任务可能与下一位同时工作。'
        : action === 'retry'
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
    setCheck('');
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
      {check && <p role="status">{check}</p>}
      {error && <p role="alert">{error}</p>}
      <div>
        {item.awaitingNativeExit ? (
          <button type="button" disabled={busy} onClick={() => act('release')}>
            原会话已结束，继续队列
          </button>
        ) : (
          <button type="button" disabled={busy} onClick={() => act('close')}>
            {waiting ? '结束等待' : '标记已核对'}
          </button>
        )}
        {!item.awaitingNativeExit && recheck && (
          <button
            type="button"
            disabled={busy}
            title={
              unsent
                ? '重新检查连接和权限，预留 1 次发言额度，发送前失败会退回'
                : '核对原会话回复，不重发任务'
            }
            onClick={checkReply}
          >
            {unsent ? '重试发送' : '重新检查回复'}
          </button>
        )}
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

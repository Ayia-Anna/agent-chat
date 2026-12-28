import { useMemo } from 'react';
import { type MessageRecord } from '@agent-chat/shared';
import { api } from '../api';
import { Avatar } from './MemberPanel';
import { Media } from './Media';
import { DELIVERY_STATE_LABELS, PRODUCT_LABELS } from './chatLabels';
import { type Timeline } from './useRoomTimeline';
import { Markdown } from './DeferredMarkdown';
export function MessageTimeline({
  timeline,
  quote,
  setActionMsg,
  openMember,
  onMutated,
  setErrorMsg,
}: {
  timeline: Timeline;
  quote: (msg: MessageRecord) => void;
  setActionMsg: (msg: MessageRecord) => void;
  openMember: (id: string, x: number, y: number) => void;
  onMutated: () => void;
  setErrorMsg: (s: string) => void;
}) {
  const {
    messages,
    members,
    room,
    listRef,
    unreadBelow,
    setUnreadBelow,
    go,
    msgRefs,
    highlightMessageId,
    latest,
    failure,
  } = timeline;
  const seats = useMemo(() => new Map(members.map((m) => [m.memberId, m])), [members]);
  return (
    <>
      {failure && (
        <div className="error-banner" role="alert">
          {failure}
          <button onClick={() => go({})}>重新加载</button>
        </div>
      )}
      <div
        className="msg-list"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 60 && unreadBelow > 0) {
            setUnreadBelow(0);
          }
        }}
      >
        {messages[0]?.seq > 1 && (
          <button className="btn-outline" onClick={() => go({ beforeSeq: String(messages[0].seq) })}>
            查看更早消息
          </button>
        )}
        {messages.map((msg) => (
          <div
            key={msg.id}
            ref={(el) => {
              if (el) msgRefs.current[msg.id] = el;
              else delete msgRefs.current[msg.id];
            }}
            className={`msg-row ${highlightMessageId === msg.id ? 'highlight' : ''}`}
          >
            <button
              className="msg-avatar"
              title="成员设置"
              disabled={!seats.has(msg.fromMemberId)}
              onClick={(e) => openMember(msg.fromMemberId, e.clientX, e.clientY)}
            >
              <Avatar
                name={msg.fromDisplayName}
                color={msg.fromAvatarColor}
                product={msg.fromProduct}
                avatar={seats.get(msg.fromMemberId)?.avatar}
                large
              />
            </button>
            <div className="msg-body">
              <div className="msg-head">
                <span className="author">{msg.fromDisplayName}</span>
                <span className="prod-tag">
                  {PRODUCT_LABELS[msg.fromProduct] ?? msg.fromProduct}
                  {msg.fromSessionTail ? ` · ${msg.fromSessionTail}` : ''}
                </span>
                {msg.audience && msg.audience !== 'all' && <small className="scope-note">历史限定消息</small>}
                <div className="meta-right">
                  <time>
                    {new Date(msg.createdAt).toLocaleTimeString('zh-CN', {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </time>
                  <span>#{String(msg.seq).padStart(2, '0')}</span>
                  <button onClick={() => quote(msg)} title="引用此消息">
                    ↩
                  </button>
                  <button
                    onClick={() => {
                      setActionMsg(msg);
                    }}
                    title="更多操作（建任务 / 记结论 / 投递回执）"
                  >
                    ···
                  </button>
                </div>
              </div>

              {msg.replyToPreview && (
                <button
                  className="quote-box"
                  title={'跳转到原消息 #' + msg.replyToPreview.seq}
                  onClick={() => {
                    const target = msgRefs.current[msg.replyToMessageId || ''];
                    if (!target && msg.replyToMessageId) go({ aroundId: msg.replyToMessageId });
                    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  }}
                >
                  <span className="quote-source">
                    #{String(msg.replyToPreview.seq).padStart(2, '0')} {msg.replyToPreview.fromDisplayName}
                  </span>
                  {msg.replyToPreview.excerpt}
                </button>
              )}

              {(msg.text !== '[附件]' || !msg.attachments?.length) && (
                <div className="msg-text">
                  <Markdown text={msg.text} tokens={msg.mentions} openMember={openMember} />
                </div>
              )}
              {msg.attachments?.map((f) => (
                <Media key={f.id} file={f} />
              ))}

              {msg.deliveries && msg.deliveries.length > 0 && (
                <div className="delivery-bar">
                  {msg.deliveries.map((d) => {
                    const name=d.targetDisplayName ?? seats.get(d.targetMemberId)?.displayName ?? '原成员';
                    const retryable=room?.mode==='live' && room.status==='active' &&
                      d.targetProduct==='antigravity' && d.state==='accepted' && d.nativeRequestId===d.id;
                    const status=d.errorText==='选择不发言' ? '未发言' : (DELIVERY_STATE_LABELS[d.state] ?? d.state);
                    return (
                      <span key={d.id} className="delivery-item">
                        <span className={`del-chip ${d.state}`}
                          title={d.errorText || (retryable ? '通知已发给 Antigravity，尚未收到回复。' : undefined)}>
                          @{name} · {status}
                        </span>
                        {retryable && (
                          <button type="button" className="retry-notice"
                            title={`仅提醒 ${name} 读取这条消息。正常等待回复时无需点击。`}
                            aria-label={`再次通知 ${name}`}
                            onClick={async () => {
                              if (!window.confirm(
                                `再次通知 ${name} 的 Antigravity 会话读取这条消息？\n仅在原通知未被读取时使用。不重复扣除群发言额度，可能产生模型费用。`,
                              )) return;
                              try {
                                await api.retryNotice(d.id, d.attemptCount);
                                onMutated();
                              } catch (e) {
                                setErrorMsg((e as Error).message);
                              }
                            }}
                          >
                            再次通知
                          </button>
                        )}
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>

      {latest > (messages.at(-1)?.seq ?? 0) && (
        <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
          <button className="btn-outline" onClick={() => go({ afterSeq: String(messages.at(-1)?.seq ?? 0) })}>
            下一页
          </button>
          <button className="btn-outline" onClick={() => go({})}>
            回到最新 · {latest - (messages.at(-1)?.seq ?? 0)}
          </button>
        </div>
      )}
      {unreadBelow > 0 && (
        <div style={{ display: 'flex', justifyContent: 'center', margin: '4px 0' }}>
          <button
            className="btn-outline"
            style={{ borderColor: 'var(--accent)', color: 'var(--accent)', fontSize: 12 }}
            onClick={() => {
              listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
              setUnreadBelow(0);
            }}
          >
            ↓ 下方有 {unreadBelow} 条新消息
          </button>
        </div>
      )}
    </>
  );
}

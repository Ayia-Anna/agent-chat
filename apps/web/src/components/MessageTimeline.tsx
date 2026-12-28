import { useMemo } from 'react';
import { type MessageRecord } from '@agent-chat/shared';
import { DeliveryBar } from './DeliveryBar';
import { Avatar } from './MemberPanel';
import { Media } from './Media';
import { PRODUCT_LABELS } from './chatLabels';
import { type Timeline } from './useRoomTimeline';
import { Markdown } from './DeferredMarkdown';
export function MessageTimeline({
  timeline,
  quote,
  setActionMsg,
  openMember,
  onMutated,
}: {
  timeline: Timeline;
  quote: (msg: MessageRecord) => void;
  setActionMsg: (msg: MessageRecord) => void;
  openMember: (id: string, x: number, y: number) => void;
  onMutated: () => void;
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
            className="msg-row"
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
                    title="转发消息"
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

              {!!msg.deliveries?.length && (
                <DeliveryBar items={msg.deliveries} seats={seats} room={room} changed={onMutated}/>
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

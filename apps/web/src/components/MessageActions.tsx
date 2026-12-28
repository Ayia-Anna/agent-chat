import { useState } from 'react';
import { type MessageRecord, type RoomRecord } from '@agent-chat/shared';
import { api, type RoomWithMembers } from '../api';
export function MessageActions({
  actionMsg,
  room,
  rooms,
  close,
  onMutated,
  onSelectRoom,
}: {
  actionMsg: MessageRecord;
  room: RoomRecord;
  rooms: RoomWithMembers[];
  close: () => void;
  onMutated: () => void;
  onSelectRoom: (id: string) => void;
}) {
  const activeRoomId = room.id;
  const [error, setErrorMsg] = useState('');
  return (
    <div className="modal-backdrop" onClick={() => close()}>
      <div className="modal-box" onClick={(e) => e.stopPropagation()}>
        <h2>转发消息 #{String(actionMsg.seq).padStart(2, '0')}</h2>
        <p style={{ fontSize: 13, color: 'var(--dim)' }}>{actionMsg.text.slice(0, 140)}</p>

        <label className="field">
          转发纯文本 · 不含附件及引用历史
          <select
            value=""
            onChange={async (e) => {
              const dest = rooms.find((r) => r.id === e.target.value);
              if (!dest || dest.mode !== room.mode) return;
              const seats = dest.members.filter((m) => !m.leftAt);
              if (
                !confirm(
                  '将以下文字作为房主消息分享给「' +
                    dest.name +
                    '」的当前成员，不唤醒模型。\n' +
                    seats.map((m) => m.displayName + ' / ' + m.sessionTail).join('、') +
                    '\n' +
                    actionMsg.text,
                )
              )
                return;
              try {
                await api.sendMessage(dest.id, {
                  text: '[房主转发] ' + actionMsg.text,
                  mode: 'post_only',
                  responderMemberIds: [],
                  visibleToMemberIds: seats.map((m) => m.memberId),
                  idempotencyKey: crypto.randomUUID(),
                });
                close();
                onMutated();
                onSelectRoom(dest.id);
              } catch (e) {
                setErrorMsg((e as Error).message);
              }
            }}
          >
            <option value="">选择目标群并预览</option>
            {rooms
              .filter((r) => r.id !== activeRoomId)
              .map((r) => (
                <option key={r.id} value={r.id}>
                  {r.projectName} / {r.name}
                </option>
              ))}
          </select>
        </label>
        {error && (
          <div role="alert" className="error-banner">
            {error}
          </div>
        )}
        <div className="modal-actions">
          <button className="btn-outline" onClick={close}>关闭</button>
        </div>
      </div>
    </div>
  );
}

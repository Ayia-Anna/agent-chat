import { useState,useEffect } from 'react';
import { type MessageRecord, type RoomMemberRecord, type RoomRecord } from '@agent-chat/shared';
import { api, type RoomWithMembers } from '../api';
import { DELIVERY_STATE_LABELS, PRODUCT_LABELS } from './chatLabels';
export function MessageActions({
  actionMsg,
  room,
  rooms,
  agentMembers,
  close,
  onMutated,
  onSelectRoom,
}: {
  actionMsg: MessageRecord;
  room: RoomRecord;
  rooms: RoomWithMembers[];
  agentMembers: RoomMemberRecord[];
  close: () => void;
  onMutated: () => void;
  onSelectRoom: (id: string) => void;
}) {
  const activeRoomId = room.id;
  const [error, setErrorMsg] = useState('');
  const [tasks,loadTasks]=useState<import('@agent-chat/shared').TaskRecord[]>([]);
  const [dependencies,depend]=useState<string[]>([]);
  const [dispatchGate,gate]=useState(false);
  useEffect(()=>{
    let alive=true;
    api.listTasks(room.mode,room.id).then(r=>{if(alive)loadTasks(r.tasks)}).catch(e=>{if(alive)setErrorMsg(e.message)});
    return ()=>{alive=false};
  },[room.id]);
  const [taskTitle, setTaskTitle] = useState(
    '跟进 #' + String(actionMsg.seq).padStart(2, '0') + '：' + actionMsg.text.slice(0, 18),
  );
  const [taskAssignee, setTaskAssignee] = useState(agentMembers[0]?.memberId ?? '');
  const [taskReviewer, setTaskReviewer] = useState(agentMembers[1]?.memberId ?? '');
  const handleCreateTaskFromMsg = async () => {
    if (!room || !actionMsg || !taskTitle.trim() || !taskAssignee || !taskReviewer) return;
    try {
      await api.createTask({
        roomId: room.id,
        sourceMessageId: actionMsg.id,
        sourceSeq: actionMsg.seq,
        title: taskTitle.trim(),dependencies,dispatchGate,
        goal: `源自 #${String(actionMsg.seq).padStart(2, '0')} (${actionMsg.fromDisplayName})：${actionMsg.text.slice(0, 80)}`,
        assigneeMemberId: taskAssignee,
        reviewerMemberId: taskReviewer,
      });
      close();
      setTaskTitle('');
      onMutated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRecordConclusion = async (msg: MessageRecord) => {
    if (!room) return;
    try {
      await api.createConclusion({
        roomId: room.id,
        title: `讨论结论 · #${String(msg.seq).padStart(2, '0')} ${msg.fromDisplayName}`,
        summary: msg.text,
        sourceMessageIds: [msg.id],
        sourceSeqs: [msg.seq],
        openQuestions: ['需由复核人补充实测结果'],
      });
      close();
      onMutated();
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => close()}>
      <div className="modal-box" onClick={(e) => e.stopPropagation()}>
        <h2>消息 #{String(actionMsg.seq).padStart(2, '0')} 操作</h2>
        <p style={{ fontSize: 13, color: 'var(--dim)' }}>{actionMsg.text.slice(0, 140)}</p>

        {actionMsg.deliveries && actionMsg.deliveries.length > 0 && (
          <div style={{ marginBottom: 14 }}>
            <div className="side-caption">投递回执（{actionMsg.deliveries.length}）</div>
            {actionMsg.deliveries.map((d) => (
              <div key={d.id} className="kv-row">
                <span className="k">@{d.targetDisplayName}</span>
                <span className="v">
                  {d.errorText === '选择不发言' ? '未发言' : (DELIVERY_STATE_LABELS[d.state] ?? d.state)} (
                  {d.id})
                </span>
              </div>
            ))}
          </div>
        )}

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
        <div className="side-caption">从该消息创建任务</div>
        <label className="field">
          任务标题
          <input value={taskTitle} onChange={(e) => setTaskTitle(e.target.value)} />
        </label>
        <label className="field">
          负责人
          <select value={taskAssignee} onChange={(e) => setTaskAssignee(e.target.value)}>
            {agentMembers.map((m) => (
              <option key={m.memberId} value={m.memberId}>
                @{m.displayName} ({PRODUCT_LABELS[m.product] ?? m.product})
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          复核人（须与负责人不同）
          <select value={taskReviewer} onChange={(e) => setTaskReviewer(e.target.value)}>
            {agentMembers.map((m) => (
              <option key={m.memberId} value={m.memberId}>
                @{m.displayName} ({PRODUCT_LABELS[m.product] ?? m.product})
              </option>
            ))}
          </select>
        </label>

        <details className="task-dependencies">
          <summary>管理员派单与前置任务 · 已选 {dependencies.length}</summary>
          <label><input type="checkbox" checked={dispatchGate} onChange={e=>gate(e.target.checked)}/>
            关联负责人派单，任务开始前和复核时暂停接单</label>
          {tasks.map(task=><label key={task.id}>
            <input type="checkbox" checked={dependencies.includes(task.id)} onChange={e=>
              depend(e.target.checked?[...dependencies,task.id]:dependencies.filter(id=>id!==task.id))}/>
            {task.title} · {task.status==='done'?'已完成':'待完成'}
          </label>)}
        </details>
        {error && (
          <div role="alert" className="error-banner">
            {error}
          </div>
        )}
        <div className="modal-actions">
          <button className="btn-outline" onClick={() => handleRecordConclusion(actionMsg)}>
            记为讨论结论
          </button>
          <button className="btn-primary" onClick={handleCreateTaskFromMsg}>
            创建任务
          </button>
        </div>
      </div>
    </div>
  );
}

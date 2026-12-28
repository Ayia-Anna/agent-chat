import {WorkspaceRail} from './WorkspaceRail';
import { DELIVERY_STATE_LABELS } from './chatLabels';
import { TaskTree } from './Operations';
import { useEffect, useMemo, useState } from 'react';
import type { ConclusionRecord, TaskRecord } from '@agent-chat/shared';
import { api } from '../api';

const STATUS_LABELS: Record<TaskRecord['status'], string> = {
  todo: '未开始',
  in_progress: '进行中',
  in_review: '待复核',
  done: '已完成',
};

interface TasksViewProps {
  workspaceMode: 'demo' | 'live';
  refreshSignal: number;
  onMutated: () => void;
  onJumpToMessage: (roomId: string, messageId: string | null) => void;
}

export function TasksView({ workspaceMode, refreshSignal, onMutated, onJumpToMessage }: TasksViewProps) {
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [conclusions, setConclusions] = useState<ConclusionRecord[]>([]);
  const [tab, setTab] = useState<'tasks' | 'conclusions'>('tasks');
  const [statusFilter, setStatusFilter] = useState<'all' | TaskRecord['status']>('all');
  const [selectedTask, setSelectedTask] = useState<TaskRecord | null>(null);
  useEffect(() => {
    api
      .listTasks(workspaceMode)
      .then((res) => {
        setTasks(res.tasks);
        setConclusions(res.conclusions);
      })
      .catch(() => {});
  }, [workspaceMode, refreshSignal]);

  const filteredTasks = useMemo(
    () => (statusFilter === 'all' ? tasks : tasks.filter((t) => t.status === statusFilter)),
    [tasks, statusFilter],
  );

  return (
    <div className="workspace">
      <WorkspaceRail>
        <div className="side-caption">
          <span>工作记录</span>
          <small>{String(tasks.length + conclusions.length).padStart(2, '0')}</small>
        </div>

        <button
          className={`room-item ${tab === 'tasks' && statusFilter === 'all' ? 'active' : ''}`}
          onClick={() => {
            setTab('tasks');
            setStatusFilter('all');
          }}
        >
          <span>任务清单</span>
          <span className="idx">{String(tasks.length).padStart(2, '0')}</span>
        </button>
        <button className={`room-item ${tab === 'conclusions' ? 'active' : ''}`} onClick={() => setTab('conclusions')}>
          <span>讨论结论</span>
          <span className="idx">{String(conclusions.length).padStart(2, '0')}</span>
        </button>

        <div className="side-caption" style={{ marginTop: 18 }}>
          <span>任务状态</span>
        </div>

        {(['todo', 'in_progress', 'in_review', 'done'] as const).map((st) => (
          <button
            key={st}
            className={`room-item ${tab === 'tasks' && statusFilter === st ? 'active' : ''}`}
            onClick={() => {
              setTab('tasks');
              setStatusFilter(st);
            }}
          >
            <span>{STATUS_LABELS[st]}</span>
            <span className="idx">{String(tasks.filter((t) => t.status === st).length).padStart(2, '0')}</span>
          </button>
        ))}

      </WorkspaceRail>

      <section className="content-pane">
        <div className="page-header">
          <div className="kicker-row">
            <span className="kicker-bar" />
            <span>WORK LOG / 04</span>
          </div>
          <div className="title-row">
            <h1>任务与结论</h1>
          </div>
          <div className="status-strip">
            <div className="strip-left">
              <span>{tab === 'tasks' ? '任务清单' : '讨论结论'}</span>
              <span className="sep">|</span>
              <span>{tab === 'tasks' ? `${filteredTasks.length} 项记录` : `${conclusions.length} 条结论`}</span>
            </div>
            <span>负责人与复核人分离</span>
          </div>
        </div>

        <div className="sheet">
          {tab === 'tasks' ? (
            <>
              <div className="list-section-head">
                <span>{statusFilter === 'all' ? '全部任务' : STATUS_LABELS[statusFilter]}</span>
                <span className="line-fill" />
                <span className="count">{String(filteredTasks.length).padStart(2, '0')}</span>
              </div>

              {filteredTasks.map((t) => (
                <div key={t.id} className="row-item">
                  <div className="col-main">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
                      <span className={`pill-tag ${t.status === 'in_progress' || t.status === 'in_review' ? 'accent' : t.status === 'done' ? 'ok' : ''}`}>
                        {STATUS_LABELS[t.status]}
                      </span>
                      <small>
                        {t.roomName} {t.sourceSeq ? `/ #${String(t.sourceSeq).padStart(2, '0')}` : ''}
                      </small>
                    </div>
                    <strong style={{ fontSize: 17 }}>{t.title}</strong>
                    <small style={{ marginTop: 4, display: 'block' }}>
                      负责人 @{t.assigneeDisplayName}　/　复核 @{t.reviewerDisplayName}
                    </small>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      className="btn-outline"
                      onClick={() => onJumpToMessage(t.roomId, t.sourceMessageId)}
                    >
                      定位原文
                    </button>
                    <button
                      className="btn-outline"
                      style={{ color: 'var(--accent)', borderColor: 'rgba(255,121,70,0.4)' }}
                      onClick={() => {
                        setSelectedTask(t);
                      }}
                    >
                      查看任务 →
                    </button>
                  </div>
                </div>
              ))}
            </>
          ) : (
            <>
              <div className="list-section-head">
                <span>已归档结论</span>
                <span className="line-fill" />
                <span className="count">{String(conclusions.length).padStart(2, '0')}</span>
              </div>

              {conclusions.map((c) => (
                <div key={c.id} className="row-item" style={{ alignItems: 'flex-start' }}>
                  <div className="col-main">
                    <small>{c.roomName} · 引用 {c.sourceSeqs.map((s) => `#${String(s).padStart(2, '0')}`).join(', ')}</small>
                    <strong style={{ fontSize: 17, margin: '4px 0 6px' }}>{c.title}</strong>
                    <p style={{ margin: '4px 0', color: 'var(--fg)', fontSize: 14, lineHeight: 1.6 }}>{c.summary}</p>
                    {c.openQuestions.length > 0 && (
                      <small style={{ color: 'var(--warn)' }}>
                        待验证项：{c.openQuestions.join('；')}
                      </small>
                    )}
                  </div>
                  <button
                    className="btn-outline"
                    onClick={() => onJumpToMessage(c.roomId, c.sourceMessageIds[0] ?? null)}
                  >
                    定位原文
                  </button>
                </div>
              ))}
            </>
          )}
        </div>
      </section>

      {selectedTask && <TaskDialog task={selectedTask} workspaceMode={workspaceMode} refreshSignal={refreshSignal}
        onMutated={onMutated} close={()=>setSelectedTask(null)}/>}
    </div>
  );
}

export function TaskDialog({task:selectedTask,workspaceMode,refreshSignal,onMutated,close}:
  Omit<TasksViewProps,'onJumpToMessage'> & {task:TaskRecord;close:()=>void}) {
  const [evidenceInput, setEvidenceInput] = useState(selectedTask.evidence);
  const [reviewNoteInput, setReviewNoteInput] = useState(selectedTask.reviewNote);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleTaskUpdate = async (nextStatus: TaskRecord['status']) => {
    if (!selectedTask) return;
    setErrorMsg(null);
    try {
      await api.updateTask(selectedTask.id, {
        status: nextStatus,
        evidence: evidenceInput,
        reviewNote: reviewNoteInput,
      });
      close();
      onMutated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
        <div className="modal-backdrop" onClick={close}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <button style={{float:"right"}} onClick={close}>关闭</button><h2>{selectedTask.title}</h2><p>{selectedTask.goal}</p>
            {selectedTask.dispatchGate&&<p>已关联负责人派单，执行期间允许接单。</p>}
            {!!selectedTask.dispatches?.length&&<details><summary>派单记录 · {selectedTask.dispatches.length}</summary>
              {selectedTask.dispatches.map(d=><p key={d.id}>{d.product} · {d.tail} · {DELIVERY_STATE_LABELS[d.state as keyof typeof DELIVERY_STATE_LABELS]??d.state} · {d.id}</p>)}
            </details>}
            {!!selectedTask.dependencies?.length&&<Dependencies task={selectedTask} mode={workspaceMode}/>}
            {workspaceMode==='live'&&<TaskTree key={selectedTask.id} id={selectedTask.id} status={selectedTask.status} refresh={refreshSignal} changed={onMutated}/>}
            <div className="kv-row">
              <span className="k">当前状态</span>
              <span className="v">{STATUS_LABELS[selectedTask.status]}</span>
            </div>
            <div className="kv-row">
              <span className="k">负责人</span>
              <span className="v">@{selectedTask.assigneeDisplayName}</span>
            </div>
            <div className="kv-row">
              <span className="k">复核人</span>
              <span className="v">@{selectedTask.reviewerDisplayName}</span>
            </div>

            <label className="field">
              验证证据（提交复核必填）
              <textarea
                rows={3}
                value={evidenceInput}
                onChange={(e) => setEvidenceInput(e.target.value)}
                placeholder="填写测试命令、退出码、基准版本与采样对比结果..."
              />
            </label>

            <label className="field">
              复核意见
              <input
                value={reviewNoteInput}
                onChange={(e) => setReviewNoteInput(e.target.value)}
                placeholder="退回原因或通过确认备注"
              />
            </label>

            {errorMsg && <div className="error-banner">{errorMsg}</div>}

            <div className="modal-actions">
              {selectedTask.status === 'todo' && (
                <button className="btn-primary" onClick={() => handleTaskUpdate('in_progress')}>
                  开始执行
                </button>
              )}
              {selectedTask.status === 'in_progress' && (
                <button className="btn-primary" onClick={() => handleTaskUpdate('in_review')}>
                  提交复核
                </button>
              )}
              {selectedTask.status === 'in_review' && (
                <>
                  <button className="btn-outline" onClick={() => handleTaskUpdate('in_progress')}>
                    退回修改
                  </button>
                  <button className="btn-primary" onClick={() => handleTaskUpdate('done')}>
                    复核通过
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
  );
}

function Dependencies({task,mode}:{task:TaskRecord;mode:'demo'|'live'}){
  const [items,set]=useState<TaskRecord[]>([]);
  useEffect(()=>{
    let alive=true;
    api.listTasks(mode,task.roomId).then(r=>{if(alive)set(r.tasks.filter(t=>task.dependencies?.includes(t.id)))}).catch(()=>{});
    return ()=>{alive=false};
  },[mode,task]);
  return <div>前置任务{items.map(t=><p key={t.id}>{t.title} · {STATUS_LABELS[t.status]}</p>)}</div>;
}
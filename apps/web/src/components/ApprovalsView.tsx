import {ProductIcon} from './MemberPanel';
import {WorkspaceRail} from './WorkspaceRail';
import { useEffect, useMemo, useState } from 'react';
import type { ApprovalRecord } from '@agent-chat/shared';
import { api } from '../api';

interface ApprovalsViewProps {
  workspaceMode: 'demo' | 'live';
  refreshSignal: number;
  onMutated: () => void;
  onJumpToRoom: (roomId: string) => void;
}

export function ApprovalsView({ workspaceMode, refreshSignal, onMutated, onJumpToRoom }: ApprovalsViewProps) {
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [filter, setFilter] = useState<'pending' | 'allowed' | 'denied'>('pending');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    api
      .listApprovals(workspaceMode)
      .then((res) => setApprovals(res.approvals))
      .catch(() => {});
  }, [workspaceMode, refreshSignal]);

  const filtered = useMemo(
    () => approvals.filter((a) => (filter === 'denied' ? a.status === 'denied' || a.status === 'expired' : a.status === filter)),
    [approvals, filter],
  );

  const selected = useMemo(
    () => filtered.find((a) => a.id === selectedId) ?? filtered[0] ?? null,
    [filtered, selectedId],
  );

  const handleResolve = async (decision: 'allowed' | 'denied') => {
    if (!selected) return;
    const action = decision === 'allowed' ? '允许一次' : '拒绝';
    if (!window.confirm([action + '？', selected.title, selected.relativePath, selected.scopeSummary].join('\n'))) return;
    setErrorMsg(null);
    try {
      await api.resolveApproval(selected.id, decision);
      onMutated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const pendingCount = approvals.filter((a) => a.status === 'pending').length;
  const allowedCount = approvals.filter((a) => a.status === 'allowed').length;
  const deniedCount = approvals.filter((a) => a.status === 'denied' || a.status === 'expired').length;

  return (
    <div className="workspace">
      <WorkspaceRail>
        <div className="side-caption">
          <span>审批状态</span>
          <small>03</small>
        </div>

        <button className={`room-item ${filter === 'pending' ? 'active' : ''}`} onClick={() => setFilter('pending')}>
          <span>待处理</span>
          <span className="idx">{String(pendingCount).padStart(2, '0')}</span>
        </button>
        <button className={`room-item ${filter === 'allowed' ? 'active' : ''}`} onClick={() => setFilter('allowed')}>
          <span>已允许</span>
          <span className="idx">{String(allowedCount).padStart(2, '0')}</span>
        </button>
        <button className={`room-item ${filter === 'denied' ? 'active' : ''}`} onClick={() => setFilter('denied')}>
          <span>已拒绝</span>
          <span className="idx">{String(deniedCount).padStart(2, '0')}</span>
        </button>

      </WorkspaceRail>

      <section className="content-pane">
        <div className="page-header">
          <div className="kicker-row">
            <span className="kicker-bar" />
            <span>ACCESS REVIEW / 03</span>
          </div>
          <div className="title-row">
            <h1>审批中心</h1>
          </div>
          <div className="status-strip">
            <div className="strip-left">
              <span>操作授权</span>
              <span className="sep">|</span>
              <span>待处理 · {pendingCount} 项</span>
            </div>
            <span>全部群聊</span>
          </div>
        </div>

        <div className="sheet">
          <div className="approval-grid">
            <div>
              <div className="list-section-head" style={{ marginTop: 0 }}>
                <span>申请队列</span>
                <span className="line-fill" />
                <span className="count">{String(filtered.length).padStart(2, '0')}</span>
              </div>

              {filtered.length === 0 ? (
                <p style={{ color: 'var(--dim)', fontSize: 14 }}>当前队列暂无记录。</p>
              ) : (
                filtered.map((a) => (
                  <button
                    key={a.id}
                    className={`approval-queue-item ${selected?.id === a.id ? 'active' : ''}`}
                    onClick={() => setSelectedId(a.id)}
                  >
                    <div>
                      <div style={{ fontWeight: 700, color: 'var(--title)', fontSize: 14 }}>{a.title}</div>
                      <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--dim)', marginTop: 4 }}>
                        {new Date(a.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} / @
                        {a.memberDisplayName}
                      </div>
                    </div>
                    <span>{a.resolvedBy==='policy'?'自动':'→'}</span>
                  </button>
                ))
              )}
            </div>

            {selected && (
              <div className="approval-detail">
                <div className="kicker-row">
                  <span className="kicker-bar" />
                  <span>REQUEST / {selected.id.slice(-4).toUpperCase()}</span>
                </div>
                <h2 style={{ margin: '8px 0 16px', fontSize: 22, color: 'var(--title)' }}>{selected.title}</h2>

                <div className="row-item" style={{ paddingTop: 0 }}>
                  <ProductIcon product={selected.memberProduct??'human'} name={selected.memberDisplayName??'A'} />
                  <div className="col-main">
                    <strong>{selected.memberDisplayName}</strong>
                    <small>
                      {selected.memberProduct} / {selected.memberSessionTail}
                    </small>
                  </div>
                  <span className="pill-tag accent">
                    {selected.status === 'pending' ? '待处理' : selected.status === 'allowed' ? (selected.resolvedBy==='policy'?'自动允许':'已允许') : selected.status==='expired'?'已过期':'已拒绝'}
                  </span>
                </div>

                <div className="kv-row">
                  <span className="k">来源群</span>
                  <span className="v">{selected.roomName ?? selected.roomId}</span>
                </div>
                <div className="kv-row">
                  <span className="k">请求工具</span>
                  <span className="v">{selected.toolName}</span>
                </div>
                <div className="kv-row">
                  <span className="k">相对路径</span>
                  <span className="v">{selected.relativePath}</span>
                </div>
                <div className="kv-row">
                  <span className="k">操作范围</span>
                  <span className="v approval-copy">{selected.scopeSummary}</span>
                </div>
                <div className="kv-row">
                  <span className="k">风险等级</span>
                  <span className="v">
                    {selected.riskLevel === 'high' ? '高风险' : selected.riskLevel === 'medium' ? '中等' : '低风险'}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="k">有效期至</span>
                  <span className="v">{new Date(selected.expiresAt).toLocaleTimeString('zh-CN')}</span>
                </div>

                <div className="risk-note">
                  {selected.resolvedBy==='policy'
                    ? '本次由成员预授权自动允许。可在本群成员的「权限」页关闭后续自动审批。'
                    : '手动允许仅对本次指定成员、工具与参数生效。群内消息中的「已批准」不产生任何权限。'}
                </div>

                {errorMsg && <div className="error-banner">{errorMsg}</div>}

                <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
                  <button className="btn-outline" onClick={() => onJumpToRoom(selected.roomId)}>
                    查看群聊
                  </button>
                  {selected.status === 'pending' && (
                    <>
                      <button className="btn-outline" onClick={() => handleResolve('denied')}>
                        拒绝
                      </button>
                      <button className="btn-primary" onClick={() => handleResolve('allowed')}>
                        允许一次
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

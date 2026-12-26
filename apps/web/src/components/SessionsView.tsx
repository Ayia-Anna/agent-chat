import {ProductIcon} from './MemberPanel';
import {WorkspaceRail} from './WorkspaceRail';
import { useEffect, useMemo, useState } from 'react';
import type { BindingRecord, PairingRecord, ProductId } from '@agent-chat/shared';
import { api, type RoomWithMembers } from '../api';

const PRODUCT_META: Array<{ id: ProductId | 'all'; label: string }> = [
  { id: 'all', label: '全部来源' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'deepseek-harness', label: 'DeepSeek Harness' },
  { id: 'kimi-code', label: 'Kimi Code' },
];

interface SessionsViewProps {
  workspaceMode: 'demo' | 'live';
  activeRoom: RoomWithMembers | null;
  onInvited: (roomId: string) => void;
  onCreateRoomWithBindings: (bindingIds: string[]) => void;
  refreshSignal: number;
}

export function SessionsView({
  workspaceMode,
  activeRoom,
  onInvited,
  onCreateRoomWithBindings,
  refreshSignal,
}: SessionsViewProps) {
  const [bindings, setBindings] = useState<BindingRecord[]>([]);
  const [productFilter, setProductFilter] = useState<ProductId | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'in_room' | 'available'>('all');
  const [query, setQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [pairing, setPairing] = useState<PairingRecord | null>(null);
  const [pairProduct, setPairProduct] = useState<ProductId>('antigravity');
  const [pairSessionId, setPairSessionId] = useState('');
  const [pairTitle, setPairTitle] = useState('');
  const [showPairModal, setShowPairModal] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [findingCodex, setFindingCodex] = useState(false);
  const [codexOrder, setCodexOrder] = useState(new Map<string,number>());

  const load = () => {
    api
      .listCandidates(workspaceMode)
      .then((res) => setBindings(res.bindings))
      .catch(() => {});
  };

  useEffect(load, [workspaceMode, refreshSignal]);

  useEffect(() => {
    if (workspaceMode !== 'live') return;
    let active=true;
    setFindingCodex(true);
    api.discoverCandidates('codex').then(res=>{
      if (!active) return;
      setCodexOrder(new Map(res.bindings.map((b,i)=>[b.id,i])));
      load();
    }).catch(()=>{ if (active) setNotice('无法更新 Codex 会话，请检查本机版本与连接器设置。'); })
      .finally(()=>{ if (active) setFindingCodex(false); });
    return ()=>{active=false;};
  }, [workspaceMode]);

  const inRoomBindingIds = useMemo(
    () => new Set((activeRoom?.members ?? []).map((m) => m.bindingId).filter(Boolean)),
    [activeRoom],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return bindings.filter((b) => {
      if (productFilter !== 'all' && b.product !== productFilter) return false;
      const inRoom = inRoomBindingIds.has(b.id);
      if (statusFilter === 'in_room' && !inRoom) return false;
      if (statusFilter === 'available' && inRoom) return false;
      if (q) {
        const hay = `${b.displayName} ${b.nativeTitle} ${b.product} ${b.sessionTail} ${b.nativeSessionId}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).sort((a,b)=>(codexOrder.get(a.id) ?? Infinity)-(codexOrder.get(b.id) ?? Infinity));
  }, [bindings, codexOrder, productFilter, statusFilter, query, inRoomBindingIds]);

  async function revoke(binding:BindingRecord){
    if(!confirm('解除 '+binding.product+' / '+binding.sessionTail+' 在所有群中的绑定？旧成员将离群，待审批请求将拒绝。原对话不会删除，已发出的调用可能继续。重新发现后需手动邀请。'))return;
    try{
      await api.revokeBinding(binding.id);
      setSelectedIds(ids=>ids.filter(id=>id!==binding.id));
      setNotice('绑定已解除。旧授权不会传给重新邀请的成员。');
      load();
    }catch(e){setNotice((e as Error).message)}
  }

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleInviteToCurrent = async () => {
    if (!activeRoom || selectedIds.length === 0) return;
    const labels = bindings.filter(b => selectedIds.includes(b.id)).map(b => b.displayName + ' / ' + b.sessionTail);
    if (!window.confirm(['邀请到「' + activeRoom.name + '」？', ...labels, '仅共享加入后的群消息。'].join('\n'))) return;
    const res = await api.addMembers(activeRoom.id, selectedIds);
    const joined = res.results.filter((r) => r.status === 'joined').length;
    const already = res.results.filter((r) => r.status === 'already_in_room').length;
    setNotice(`批量邀请完成：已加入 ${joined}、原本在群 ${already}、失败 ${res.results.length - joined - already}（未自动共享入群前旧历史）`);
    setSelectedIds([]);
    onInvited(activeRoom.id);
  };

  const [pairError, setPairError] = useState('');
  const handleStartPairing = async () => {
    setPairError('');
    try { setPairing((await api.createPairing(pairProduct)).pairing); }
    catch (err) { setPairError(String(err)); }
  };

  const handleClaimAndConfirm = async () => {
    if (!pairing) return;
    setPairError('');
    try {
      if (pairing.status !== 'claimed') {
        const current = (await api.pairing(pairing.code)).pairing;
        if (current.status === 'claimed') {
          setPairing(current);
          return;
        }
        if (!pairSessionId.trim()) {
          setPairError('尚未认领，请先在原窗口认领，或填写原生会话 ID。');
          return;
        }
        const res = await api.claimPairing(pairing.code, {
          product: pairing.product, nativeSessionId: pairSessionId.trim(),
          nativeTitle: pairTitle.trim() || pairing.product + ' 对话', projectPath: pairing.projectPath,
        });
        setPairing(res.pairing);
        return;
      }
      await api.confirmPairing(pairing.code);
    } catch (err) { setPairError(String(err)); return; }
    setShowPairModal(false);
    setPairing(null);
    setPairSessionId('');
    setPairTitle('');
    setNotice('已完成一次性配对绑定，新会话已出现在目录中。');
    load();
  };

  return (
    <div className="workspace">
      <WorkspaceRail>
        <div className="side-caption">
          <span>成员来源</span>
          <small>{String(PRODUCT_META.length - 1).padStart(2, '0')}</small>
        </div>

        {PRODUCT_META.map((p) => {
          const count =
            p.id === 'all' ? bindings.length : bindings.filter((b) => b.product === p.id).length;
          return (
            <button
              key={p.id}
              className={`room-item ${productFilter === p.id ? 'active' : ''}`}
              onClick={() => setProductFilter(p.id)}
            >
              <span>{p.label}</span>
              <span className="idx">{String(count).padStart(2, '0')}</span>
            </button>
          );
        })}

        {workspaceMode === 'live' && <button className="dashed-btn" onClick={() => setShowPairModal(true)}>
          + 一次性配对码绑定
        </button>}

        {workspaceMode === 'live' && (
          <button
            className="dashed-btn"
            onClick={async () => {
              const results = await Promise.all((['codex','opencode','deepseek-harness','kimi-code'] as const)
                .map(async product => api.discoverCandidates(product).then(r=>product+' '+r.discovered).catch(()=>product+' 探测失败')));
              setNotice(results.join(' · '));
              load();
            }}
          >
            ↻ 探测本机已有会话
          </button>
        )}

      </WorkspaceRail>

      <section className="content-pane">
        <div className="page-header">
          <div className="kicker-row">
            <span className="kicker-bar" />
            <span>MEMBER LIBRARY / 02</span>
          </div>
          <div className="title-row">
            <h1>成员库</h1>
          </div>
          <div className="status-strip">
            <div className="strip-left">
              <span>{activeRoom?.projectName ?? '默认项目'}</span>
              <span className="sep">|</span>
              <span>当前群 · {activeRoom?.name ?? '未选择'}</span>
            </div>
            <button onClick={() => onCreateRoomWithBindings(selectedIds)}>+ 新建讨论群</button>
          </div>
        </div>

        <div className="sheet">
          {findingCodex && <p role="status">正在读取本机 Codex 对话…</p>}
          {notice && (
            <div className="risk-note" style={{ marginTop: 0 }}>
              {notice}
            </div>
          )}

          <div className="search-row">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索会话、应用或 ID 尾号"
            />
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | 'in_room' | 'available')}
            >
              <option value="all">全部状态</option>
              <option value="available">可邀请</option>
              <option value="in_room">已在当前群</option>
            </select>
          </div>

          <div className="list-section-head">
            <span>可邀请成员</span>
            <span className="line-fill" />
            <span className="count">{String(filtered.length).padStart(2, '0')}</span>
          </div>

          {filtered.length === 0 ? (
            <p style={{ color: 'var(--dim)', fontSize: 14 }}>
              当前条件下没有匹配的会话。可更换筛选条件，或使用左侧「一次性配对码绑定」接入真实窗口。
            </p>
          ) : (
            filtered.map((b) => {
              const inRoom = inRoomBindingIds.has(b.id);
              const picked = selectedIds.includes(b.id);
              return (
                <div key={b.id} className="row-item">
                  <ProductIcon product={b.product} name={b.displayName} />
                  <div className="col-main">
                    <strong>{b.displayName}</strong>
                    <small>
                      {b.product} / {b.sessionTail}
                      {!b.isDemo && b.surface==='codex-desktop' && ' · 桌面'}
                      {!b.isDemo && b.product==='codex' && codexOrder.has(b.id) && ' · 自动唤醒'}
                      {b.product === 'opencode' && !b.projectPath && ' · 目录未确认'}
                    </small>
                  </div>
                  <div className="col-mid">{b.nativeTitle}
                    {!b.isDemo&&<div className="binding-actions">
                      <button onClick={()=>navigator.clipboard.writeText(b.nativeSessionId).then(()=>setNotice('已复制原对话 ID')).catch(()=>setNotice(b.nativeSessionId))}>复制 ID</button>
                      <button onClick={()=>void revoke(b)}>解除绑定</button>
                    </div>}
                  </div>
                  <span className={`pill-tag ${inRoom ? '' : 'accent'}`}>
                    {inRoom ? '已在群内' : '可邀请'}
                  </span>
                  {inRoom ? (
                    <span className="pill-tag">已加入</span>
                  ) : (
                    <button
                      className={picked ? 'btn-primary' : 'btn-outline'}
                      onClick={() => toggleSelect(b.id)}
                    >
                      {picked ? '已选 ✓' : '选择'}
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="sticky-batch-bar">
          <span style={{ fontSize: 14, color: 'var(--dim)' }}>
            已选 <strong style={{ color: 'var(--title)' }}>{selectedIds.length}</strong> 位（跨筛选保留选择）
          </span>
          <div style={{ display: 'flex', gap: 10 }}>
            <button
              className="btn-outline"
              disabled={selectedIds.length === 0}
              onClick={() => setSelectedIds([])}
            >
              清空
            </button>
            <button
              className="btn-outline"
              disabled={selectedIds.length === 0}
              onClick={() => onCreateRoomWithBindings(selectedIds)}
            >
              带着选择建新群
            </button>
            <button
              className="btn-primary"
              disabled={!activeRoom || selectedIds.length === 0}
              onClick={handleInviteToCurrent}
            >
              邀请到群
            </button>
          </div>
        </div>
      </section>

      {showPairModal && (
        <div className="modal-backdrop" onClick={() => setShowPairModal(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h2>一次性配对码绑定原会话</h2>
            <label className="field">
              目标产品
              <select
                disabled={!!pairing}
                value={pairProduct}
                onChange={(e) => setPairProduct(e.target.value as ProductId)}
              >
                <option value="antigravity">Antigravity App</option>
                <option value="codex">Codex</option>
                <option value="opencode">OpenCode</option>
                <option value="deepseek-harness">DeepSeek Harness</option>
                <option value="kimi-code">Kimi Code</option>
              </select>
            </label>

            {pairError && <p role="alert">{pairError}</p>}
            {!pairing ? (
              <div className="modal-actions">
                <button className="btn-outline" onClick={() => setShowPairModal(false)}>
                  取消
                </button>
                <button className="btn-primary" onClick={handleStartPairing}>
                  生成配对码
                </button>
              </div>
            ) : (
              <>
                <div className="risk-note">
                  <div>
                    一次性配对码：<strong>{pairing.code}</strong>　·　指纹：<strong>{pairing.fingerprint}</strong>
                  </div>
                  <div style={{ marginTop: 6, color: 'var(--fg)' }}>
                    在目标原窗口中调用 <code>room_join(code="{pairing.code}")</code>，或在下方手动登记已知会话 ID 并核对指纹：
                  </div>
                </div>
                <label className="field">
                  目标原生会话 ID（UUID / Conversation ID）
                  <input
                    disabled={pairing.status === 'claimed'}
                    value={pairing.claimedNativeSessionId ?? pairSessionId}
                    onChange={(e) => setPairSessionId(e.target.value)}
                    placeholder="例如：conv_7c20... 或 Codex 线程 UUID"
                  />
                </label>
                <label className="field">
                  显示标题
                  <input
                    disabled={pairing.status === 'claimed'}
                    value={pairing.claimedTitle ?? pairTitle}
                    onChange={(e) => setPairTitle(e.target.value)}
                    placeholder="例如：线上超时排查"
                  />
                </label>
                <div className="modal-actions">
                  <button className="btn-outline" onClick={() => setPairing(null)}>
                    重新生成
                  </button>
                  <button
                    className="btn-primary"

                    onClick={handleClaimAndConfirm}
                  >
                    {pairing.status === 'claimed' ? '核对并确认绑定' : '检查认领或登记会话'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

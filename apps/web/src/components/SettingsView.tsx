import { UpdateSettings } from './UpdateSettings';
import { Icon } from './Icon';
import { ProductIcon } from './MemberPanel';
import { WorkspaceRail } from './WorkspaceRail';
import { useEffect, useState } from 'react';
import type { ConnectorStatusRecord, ProductId } from '@agent-chat/shared';
import { api, apiFetch } from '../api';

const STATUS_BADGE: Record<ConnectorStatusRecord['detectedStatus'], { text: string; cls: string }> = {
  found: { text: '已发现', cls: 'ok' },
  needs_auth: { text: '需授权/配对', cls: 'accent' },
  not_installed: { text: '未安装', cls: '' },
  incompatible: { text: '版本不兼容', cls: '' },
  mock_only: { text: '模拟模式', cls: '' },
};

export type SettingsSection = 'connectors' | 'prefs' | 'privacy' | 'context' | 'updates';
interface SettingsViewProps {
  section: SettingsSection;
  setSection: (section: SettingsSection) => void;
  updates: import('../useSoftwareUpdate').SoftwareUpdates;
  workspaceMode: 'demo' | 'live';
  onChangeWorkspaceMode: (m: 'demo' | 'live') => void;
  onMutated: () => void;
}

export function SettingsView({
  section, setSection, updates,
  workspaceMode,
  onChangeWorkspaceMode,
  onMutated,
}: SettingsViewProps) {
  const [stopReport, setStopReport] = useState('');
  async function stopAll() {
    if (
      !confirm(
        '停止当前' +
          (workspaceMode === 'live' ? '真实' : '演示') +
          '工作区所有群聊并拒绝待审批请求？不会关闭原生窗口，部分已发出调用可能继续。',
      )
    )
      return;
    try {
      const result = await api.stopWorkspace(workspaceMode);
      setStopReport(['已停止 ' + result.stopped + ' 个群聊', ...result.externalWarnings].join('\n'));
      onMutated();
    } catch (e) {
      setStopReport((e as Error).message);
    }
  }
  const [connectors, setConnectors] = useState<ConnectorStatusRecord[]>([]);
  const [probing, setProbing] = useState(true);
  const [exportData, setExportData] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = () => {
    setProbing(true);
    api
      .listConnectors(workspaceMode)
      .then((res) => setConnectors(res.connectors))
      .catch(() => {})
      .finally(() => setProbing(false));
  };

  useEffect(load, [workspaceMode]);

  const handleToggle = async (product: ProductId, enabled: boolean) => {
    await api.updateConnector(product, enabled, workspaceMode);
    setNotice(`${product} 连接器已${enabled ? '启用' : '停用'}（停用不移除已有成员或历史记录）。`);
    onMutated();
    load();
  };

  return (
    <div className="workspace">
      <WorkspaceRail>
        <div className="side-caption">
          <span>偏好设置</span>
          <small>05</small>
        </div>

        <button
          className={`room-item ${section === 'connectors' ? 'active' : ''}`}
          onClick={() => setSection('connectors')}
        >
          <span>连接管理</span>
          <span className="idx">01</span>
        </button>
        <button
          className={`room-item ${section === 'prefs' ? 'active' : ''}`}
          onClick={() => setSection('prefs')}
        >
          <span>工作区模式</span>
          <span className="idx">02</span>
        </button>
        <button
          className={`room-item ${section === 'privacy' ? 'active' : ''}`}
          onClick={() => setSection('privacy')}
        >
          <span>数据与隐私</span>
          <span className="idx">03</span>
        </button>

        <button
          className={section === 'context' ? 'room-item active' : 'room-item'}
          onClick={() => setSection('context')}
        >
          <span>群聊上下文</span>
          <span className="idx">04</span>
        </button>
        <button
          className={section === 'updates' ? 'room-item active' : 'room-item'}
          onClick={() => setSection('updates')}
        >
          <span>检查更新</span>
          <span className="idx">05</span>
        </button>
      </WorkspaceRail>

      <section className="content-pane">
        <div className="page-header">
          <div className="kicker-row">
            <span className="kicker-bar" />
            <span>PREFERENCES / 05</span>
          </div>
          <div className="title-row">
            <h1>设置</h1>
          </div>
          <div className="status-strip">
            <div className="strip-left">
              <span>本地工作区</span>
              <span className="sep">|</span>
              <span>
                {section === 'connectors'
                  ? '连接管理'
                  : section === 'prefs'
                    ? '工作区模式'
                    : section === 'context'
                      ? '群聊上下文'
                      : section === 'updates' ? '检查更新' : '数据与隐私'}
              </span>
            </div>
            {section === 'connectors' && <button onClick={load}>
              {workspaceMode === 'demo' ? '刷新演示连接' : '↻ 重新探测本机连接器'}
            </button>}
          </div>
        </div>

        <div className="sheet">
          {section === 'updates' && <UpdateSettings updates={updates} />}
          {section !== 'updates' && notice && (
            <div className="risk-note" style={{ marginTop: 0 }}>
              {notice}
            </div>
          )}

          {section === 'connectors' && (
            <>
              <div className="list-section-head">
                <span>{workspaceMode === 'demo' ? 'Agent 连接（演示）' : 'Agent 连接（本机实时探测）'}</span>
                <span className="line-fill" />
                <span className="count">{probing ? '...' : String(connectors.length).padStart(2, '0')}</span>
              </div>

              {workspaceMode === 'live' && <OpenCodeAccess reload={load} />}
              {probing && connectors.length === 0 && (
                <p style={{ color: 'var(--dim)', fontSize: 14 }}>
                  正在只读探测本机已安装的 Agent 运行时与版本...
                </p>
              )}

              {connectors.map((c) => {
                const badge = STATUS_BADGE[c.detectedStatus];
                return (
                  <div key={c.product} className="row-item">
                    <ProductIcon product={c.product} name={c.name} disabled={!c.enabled} />
                    <div className="col-main">
                      <strong>
                        {c.name}{' '}
                        {c.version && (
                          <span
                            style={{
                              fontFamily: 'var(--mono)',
                              fontSize: 12,
                              color: 'var(--dim)',
                              fontWeight: 400,
                            }}
                          >
                            ({c.version})
                          </span>
                        )}
                      </strong>
                      <small>{c.detail}</small>
                    </div>
                    <span className={`pill-tag ${badge.cls}`}>{badge.text}</span>
                    <button className="btn-outline" onClick={() => handleToggle(c.product, !c.enabled)}>
                      {c.enabled ? '停用' : '启用'}
                    </button>
                  </div>
                );
              })}

              <p style={{ marginTop: 18, fontSize: 13, color: 'var(--dim)' }}>
                所有探测仅检查可执行文件、版本与受支持能力，不读取聊天正文、历史数据库或账户凭据。
              </p>
            </>
          )}

          {section === 'prefs' && (
            <div>
              <div className="list-section-head">
                <span>当前工作区</span>
                <span className="line-fill" />
              </div>
              <div className="workspace-choice">
                <div>
                  <strong>{workspaceMode === 'live' ? '真实工作区' : '演示区'}</strong>
                  <p>{workspaceMode === 'live'
                    ? '群聊可调用已授权的本机成员。想先体验功能，可以进入演示区，使用示例群和模拟回复。'
                    : '仅使用示例数据和模拟回复，不调用真实模型。重新加载工作台会回到真实工作区。'}</p>
                </div>
                <button className="btn-outline" onClick={() => onChangeWorkspaceMode(workspaceMode === 'live' ? 'demo' : 'live')}>
                  <Icon name="swap" size={16} />
                  {workspaceMode === 'live' ? '进入演示区' : '返回真实工作区'}
                </button>
              </div>
              <p className="workspace-note">两个工作区的数据相互隔离。切换后，原工作区正在执行的任务会继续运行。</p>
              <div className="list-section-head">
                <span>讨论管理</span>
                <span className="line-fill" />
              </div>
              <button className="btn-outline" onClick={() => void stopAll()}>
                停止当前工作区全部群聊
              </button>
              {stopReport && (
                <p role="status" style={{ whiteSpace: 'pre-wrap' }}>
                  {stopReport}
                </p>
              )}
            </div>
          )}

          {section === 'context' && <ContextSettings />}
          {section === 'privacy' && (
            <div>
              <div className="list-section-head">
                <span>脱敏导出与示例重置</span>
                <span className="line-fill" />
              </div>
              <div style={{ display: 'flex', gap: 12, marginBottom: 16 }}>
                <button
                  className="btn-outline"
                  onClick={async () => {
                    const data = await api.exportSanitized(workspaceMode);
                    setExportData(JSON.stringify(data, null, 2));
                  }}
                >
                  查看脱敏导出摘要
                </button>
                <button className="btn-outline" title="本次运行最近 500 条记录，含两个工作区，省略正文、路径和账号"
                  onClick={async()=>{
                    try{
                      const data=await apiFetch('/v1/diagnostics');
                      const json=JSON.stringify(data,null,2);
                      setExportData(json);
                      const link=document.createElement('a');
                      link.href=URL.createObjectURL(new Blob([json],{type:'application/json'}));
                      link.download='agent-chat-diagnostics.json';
                      link.click();
                      setTimeout(()=>URL.revokeObjectURL(link.href),30000);
                    }catch(e){setExportData((e as Error).message)}
                  }}>
                  导出运行诊断
                </button>
                <button
                  className="btn-outline"
                  style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                  onClick={async () => {
                    if (!window.confirm('重置演示区将清除新增的示例群、任务和聊天记录。确定继续？')) return;
                    await api.resetDemo();
                    setNotice('已重置示例演示区数据（真实绑定与原生会话不受影响）。');
                    onMutated();
                  }}
                >
                  重置示例数据
                </button>
              </div>
              <CleanupSettings />
              {exportData && (
                <pre
                  style={{
                    background: '#111110',
                    border: '1px solid var(--line)',
                    padding: 14,
                    fontSize: 12,
                    fontFamily: 'var(--mono)',
                    overflow: 'auto',
                    maxHeight: 360,
                  }}
                >
                  {exportData}
                </pre>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function OpenCodeAccess({ reload }: { reload: () => void }) {
  const [endpoint, setEndpoint] = useState('');
  const [kind, setKind] = useState('password');
  const [value, setValue] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  async function update(method: string) {
    setBusy(true);
    try {
      const result = await api.openCodeAccess(
        method,
        method === 'PUT' ? { endpoint, kind, value } : undefined,
      );
      setEndpoint(result.endpoint);
      setStatus(result.configured ? '已保存本机凭据' : '未保存凭据');
      if (method !== 'GET') reload();
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(false);
      setValue('');
    }
  }
  useEffect(() => {
    void update('GET');
  }, []);
  return (
    <details style={{ margin: '12px 0' }}>
      <summary>OpenCode 本机认证　{status}</summary>
      <form
        className="field"
        style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          void update('PUT');
        }}
      >
        <input
          aria-label="服务地址"
          required
          value={endpoint}
          onChange={(e) => setEndpoint(e.target.value)}
        />
        <select
          aria-label="认证方式"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setValue('');
          }}
        >
          <option value="password">Basic 密码</option>
          <option value="pair">opencode pair 配对码</option>
        </select>
        <input
          type="password"
          autoComplete="off"
          required
          placeholder={kind === 'pair' ? '仅输入一次性码' : 'opencode 用户密码'}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <button className="btn-outline" disabled={busy}>
          验证并保存
        </button>
        <button className="btn-outline" type="button" disabled={busy} onClick={() => void update('DELETE')}>
          清除本机凭据
        </button>
      </form>
    </details>
  );
}

type ContextBudget = { auto: boolean; tokens: number; history: number; dedup: boolean };
function ContextSettings() {
  const [value, setValue] = useState<ContextBudget>();
  const [status, setStatus] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const ac = new AbortController();
    apiFetch<{ preferences: { context?: ContextBudget } }>('/v1/preferences', { signal: ac.signal })
      .then(({ preferences }) =>
        setValue(preferences.context ?? { auto: true, tokens: 8192, history: 3, dedup: true }),
      )
      .catch((e) => {
        if (!ac.signal.aborted) setStatus(e.message);
      });
    return () => ac.abort();
  }, []);
  if (!value) return <p>{status || '正在读取设置…'}</p>;
  function update(change: Partial<ContextBudget>) {
    setValue((v) => ({ ...v!, ...change }));
    setStatus('');
  }
  return (
    <form
      style={{ maxWidth: 650, display: 'grid', gap: 18 }}
      onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        try {
          await apiFetch('/v1/preferences', { method: 'PATCH', body: JSON.stringify({ context: value }) });
          setStatus('已保存，下次投递生效');
        } catch (error) {
          setStatus((error as Error).message);
        } finally {
          setSaving(false);
        }
      }}
    >
      <div className="list-section-head">每次发送给成员的群聊内容</div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 18 }}>
        <label className="field">
          预算上限（估算 Token）
          <input
            required
            type="number"
            min={2000}
            max={32768}
            value={value.tokens || ''}
            onChange={(e) => update({ tokens: e.target.valueAsNumber })}
          />
        </label>
        <label className="field">
          最近消息条数
          <input
            required
            type="number"
            min={0}
            max={40}
            value={Number.isNaN(value.history) ? '' : value.history}
            onChange={(e) => update({ history: e.target.valueAsNumber })}
          />
        </label>
      </div>
      <label>
        <input type="checkbox" checked={value.auto} onChange={(e) => update({ auto: e.target.checked })} />{' '}
        根据已知模型窗口自动缩小预算
      </label>
      <label>
        <input type="checkbox" checked={value.dedup} onChange={(e) => update({ dedup: e.target.checked })} />{' '}
        减少重复发送同一话题中已完整送达的历史消息
      </label>
      <div style={{ lineHeight: 1.8, opacity: 0.76 }}>
        优先保留当前消息和明确引用，再补充最近可见的群聊。设为 0
        条仍保留引用。超出预算只节选投递内容，群内原文不变。
        <br />
        无法获取模型窗口时使用设定上限。预算按投递正文和协作指引估算，不含附件、工具结果和原会话历史。本地路径按文字传递，不会自动读取文件。
      </div>
      <div>
        <button className="btn-primary" disabled={saving}>
          保存上下文设置
        </button>{' '}
        <span role="status">{status}</span>
      </div>
    </form>
  );
}

function CleanupSettings() {
  const [items, setItems] = useState<{ key: string; folder: string }[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [report, setReport] = useState('');
  const [busy, setBusy] = useState(false);
  async function run(remove = false) {
    if (
      remove &&
      !window.confirm('永久删除勾选的 ' + selected.length + ' 个本地目录？聊天记录与群内附件会保留。')
    )
      return;
    setBusy(true);
    try {
      const result = await apiFetch<{ items: typeof items; skipped: number }>('/v1/cleanup', {
        method: 'POST',
        body: JSON.stringify(remove ? { confirmed: true, selection: selected } : {}),
      });
      setItems(remove ? [] : result.items);
      setSelected([]);
      setReport(
        remove
          ? '已清理 ' + result.items.length + ' 项，跳过 ' + result.skipped + ' 项'
          : '可清理 ' + result.items.length + ' 项',
      );
    } catch (e) {
      setReport((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <div className="list-section-head">
        本机交付与工作树
        <span className="line-fill" />
      </div>
      <p>跳过仍被群附件引用的原始目录。仅列出可安全清理的交付目录和已完成且无改动的工作树。每次最多 100 项。</p>
      <button disabled={busy} className="btn-outline" onClick={() => run()}>
        预览可清理目录
      </button>{' '}
      <span role="status">{report}</span>
      {items.map(({ key, folder }) => (
        <label key={key} style={{ display: 'block', overflowWrap: 'anywhere', marginBlock: 12 }}>
          <input
            type="checkbox"
            disabled={busy}
            checked={selected.includes(key)}
            onChange={(e) =>
              setSelected(e.target.checked ? [...selected, key] : selected.filter((k) => k !== key))
            }
          />{' '}
          {folder}
        </label>
      ))}
      {items.length > 0 && (
        <button className="btn-outline" disabled={busy || !selected.length} onClick={() => run(true)}>
          清理选中目录（{selected.length}）
        </button>
      )}
    </section>
  );
}

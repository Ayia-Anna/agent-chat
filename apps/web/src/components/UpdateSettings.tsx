import { steps, type SoftwareUpdates } from '../useSoftwareUpdate';
import { Markdown } from './DeferredMarkdown';

export function UpdateSettings({updates}:{updates:SoftwareUpdates}) {
  const { state, phase, restarted, sending, busy, error, request } = updates;
  const available = state?.relation === 'newer';
  const description = restarted ? '更新完成，请刷新页面以加载新版工作台。'
    : steps[phase] || (sending ? '正在请求…'
    : state?.relation === 'older' ? '当前版本高于 GitHub 最新正式版。'
    : state?.relation === 'same' ? '已是最新版本。'
    : !available ? '点击检查更新，获取 GitHub 最新正式版及更新说明。'
    : !state.size ? '当前发布缺少可验证的 Windows 更新包。'
    : !state.desktop ? '请从开始菜单启动 Agent Chat 桌面版后再检查更新。'
    : '将自动备份数据库并重启工作台。请先保存草稿并处理待审批请求。');

  return <div className="update-settings">
    <div className="list-section-head"><span>软件更新</span><span className="line-fill" /><span className="count">WINDOWS / x64</span></div>
    <div className="update-summary">
      <div><small>当前版本</small><strong>{state ? 'v'+state.current : '—'}</strong></div>
      <div><small>最新版本</small><strong>{state?.latest ? 'v'+state.latest : '—'}</strong></div>
      <div className="update-actions">
        {restarted ? <button className="btn-primary" onClick={()=>location.reload()}>刷新工作台</button> : <>
          <button className={available ? 'btn-outline' : 'btn-primary'} disabled={busy} onClick={()=>request('check')}>检查更新</button>
          {available && !!state.size && state.desktop &&
            <button className="btn-primary" disabled={busy} onClick={()=>request('install')}>一键更新并重启</button>}
        </>}
      </div>
    </div>
    <p className="workspace-note" role="status">{description}</p>
    {(error || state?.error) && <p className="error-banner" role="alert">{error || state?.error}</p>}
    <div className="list-section-head"><span>更新内容</span><span className="line-fill" />
      <span className="count">{[state?.published,state?.size && (state.size/1048576).toFixed(1)+' MB'].filter(Boolean).join(' · ')}</span>
    </div>
    {state?.notes ? <Markdown text={state.notes}/> : <p className="workspace-note">来源 · GitHub / Ayia-Anna / agent-chat</p>}
  </div>;
}

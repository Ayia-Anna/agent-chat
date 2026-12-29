import { initialRefresh, refreshViews } from './event-refresh';
import { enableRoomLinks, readRoomLink } from './room-links';
import { useSoftwareUpdate } from './useSoftwareUpdate';
import type { SettingsSection } from './components/SettingsView';
import { TitleTools } from './components/TitleTools';
import { WindowControls } from './components/WindowControls';
import type { ApprovalRecord } from '@agent-chat/shared';
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { api, apiFetch, type RoleTemplate, subscribeRoomEvents, type RoomWithMembers } from './api';
import { ChatView } from './components/ChatView';
const SessionsView = lazy(() =>
  import('./components/SessionsView').then((m) => ({ default: m.SessionsView })),
);
const ApprovalsView = lazy(() =>
  import('./components/ApprovalsView').then((m) => ({ default: m.ApprovalsView })),
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView })),
);

import { NavigationContext, type TabKey } from './components/WorkspaceRail';

export function App() {
  const updates = useSoftwareUpdate();
  const [section, setSection] = useState<SettingsSection>('connectors');
  type Place = { tab: TabKey; room: string };
  const [past, setPast] = useState<Place[]>([]);
  const [future, setFuture] = useState<Place[]>([]);
  const [tab, setTab] = useState<TabKey>('chat');
  const [connection, setConnection] = useState<'connecting' | 'online' | 'retrying'>('connecting');
  const [workspaceMode, setWorkspaceMode] = useState<'demo' | 'live'>('live');
  const [projects, setProjects] = useState(['默认项目']);
  const [pinnedProjects, setPinnedProjects] = useState<string[]>([]);
  const [versions, setVersions] = useState(new Map<string, import('./api').ProjectVersion>());
  const [projectFolders, setProjectFolders] = useState(new Map<string, string[]>());
  const [project, setProject] = useState('默认项目');
  const [rooms, setRooms] = useState<RoomWithMembers[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string>('');
  const [roomLink, setRoomLink] = useState(() => readRoomLink(location.hash));
  const [linkError, setLinkError] = useState('');
  const [mentionTarget, setMentionTarget] = useState<{ roomId: string; messageId: string }>();
  const [requests, setRequests] = useState<ApprovalRecord[]>([]);
  const pendingApprovals = requests.length;
  const [refresh, setRefresh] = useState(initialRefresh);
  const queueSources = useRef(new Set<string>());
  const currentRoom = useRef(activeRoomId);
  useEffect(() => {
    currentRoom.current = activeRoomId;
  }, [activeRoomId]);
  const [showNewRoomModal, setShowNewRoomModal] = useState(false);
  const [isolateHosts, setIsolateHosts] = useState(false);
  const [exclusive, setExclusive] = useState(false);
  const [templates, setTemplates] = useState<RoleTemplate[]>([]);
  const [roles, selectRoles] = useState<string[]>([]);
  const [creating, lock] = useState(false);
  const [seatResults, showResults] = useState<{ title: string; error?: string }[]>([]);
  const roleUrl = '/v1/roles?mode=' + workspaceMode;
  useEffect(() => {
    if (!showNewRoomModal) return;
    let alive = true;
    selectRoles([]);
    setTemplates([]);
    apiFetch<{ roles: RoleTemplate[] }>(roleUrl)
      .then((r) => {
        if (alive) setTemplates(r.roles);
      })
      .catch((e) => {
        if (alive) setCreationError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [roleUrl, showNewRoomModal]);
  const [creationError, setCreationError] = useState('');
  const [newRoomName, setNewRoomName] = useState('');
  const [newRoomBindings, setNewRoomBindings] = useState<string[]>([]);
  useEffect(() => {
    setExclusive(false);
    setIsolateHosts(false);
    setCreationError('');
  }, [newRoomBindings]);

  function visit(next: TabKey, room = activeRoomId, step: -1 | 0 | 1 = 0) {
    if (next === tab && room === activeRoomId) return;
    const current = { tab, room: activeRoomId };
    setPast(step < 0 ? past.slice(0, -1) : [...past.slice(-49), current]);
    setFuture(step < 0 ? [...future, current] : step > 0 ? future.slice(0, -1) : []);
    setActiveRoomId(room);
    if (next === 'settings') setSection('connectors');
    setTab(next);
  }
  function move(step: -1 | 1) {
    const target = (step < 0 ? past : future).at(-1);
    if (target) visit(target.tab, target.room, step);
  }

  function switchWorkspace(next: 'demo' | 'live') {
    if (next === workspaceMode) return;
    setTab('chat');
    setPast([]);
    setFuture([]);
    setRooms([]);
    setProjects(['默认项目']);
    setPinnedProjects([]);
    setProject('默认项目');
    setVersions(new Map());
    setProjectFolders(new Map());
    setActiveRoomId('');
    setNewRoomBindings([]);
    setNewRoomName('');
    setShowNewRoomModal(false);
    setRequests([]);
    setWorkspaceMode(next);
  }

  const triggerRefresh = useCallback(() => {
    setRefresh((state) => refreshViews(state, null, ''));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api
      .listRooms(workspaceMode, signal)
      .then((res) => {
        if (signal.aborted) return;
        setRooms(res.rooms);
        setProjects(res.projects);
        setPinnedProjects(res.pinnedProjects ?? []);
        setVersions(new Map(Object.entries(res.projectVersions)));
        setProjectFolders(new Map(Object.entries(res.projectFolders ?? {})));
        const validIds = new Set(res.rooms.map((r) => r.id));
        const available = (place: Place) => !place.room || validIds.has(place.room);
        setPast((history) => (history.every(available) ? history : history.filter(available)));
        setFuture((history) => (history.every(available) ? history : history.filter(available)));
        setProject((name) => (res.projects.includes(name) ? name : '默认项目'));
        setActiveRoomId((current) =>
          res.rooms.some((r) => r.id === current) ? current : (res.rooms[0]?.id ?? ''),
        );
      })
      .catch(() => {});

    return () => controller.abort();
  }, [workspaceMode, refresh.rooms]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api
      .listApprovals(workspaceMode, signal)
      .then((res) => {
        if (signal.aborted) return;
        setRequests(res.approvals.filter((a) => a.status === 'pending'));
      })
      .catch(() => {});

    return () => {
      controller.abort();
    };
  }, [workspaceMode, refresh.approvals]);

  useEffect(() => {
    const followHash = () => setRoomLink(readRoomLink(location.hash));
    window.addEventListener('hashchange', followHash);
    return () => window.removeEventListener('hashchange', followHash);
  }, []);
  useEffect(() => {
    if (!roomLink) return;
    const { mode, roomId } = roomLink;
    const controller = new AbortController();
    const { signal } = controller;
    setLinkError('');
    api
      .listRooms(mode, signal)
      .then(({ rooms }) => {
        if (signal.aborted) return;
        if (!rooms.some((room) => room.id === roomId)) throw new Error('群聊不存在或已删除');
        setMentionTarget(undefined);
        setShowNewRoomModal(false);
        if (workspaceMode === mode) visit('chat', roomId);
        else {
          switchWorkspace(mode);
          setActiveRoomId(roomId);
        }
        triggerRefresh();
      })
      .catch((err) => {
        if (!signal.aborted) setLinkError(err.message);
      })
      .finally(() => {
        if (signal.aborted) return;
        setRoomLink(undefined);
        if (readRoomLink(location.hash))
          history.replaceState(history.state, '', location.pathname + location.search);
      });
    return () => controller.abort();
  }, [roomLink]);
  useEffect(() => {
    if (!linkError) return;
    const timer = window.setTimeout(() => setLinkError(''), 4000);
    return () => window.clearTimeout(timer);
  }, [linkError]);

  useEffect(() => {
    const bridge = (
      window as Window & { chrome?: { webview?: EventTarget & { postMessage(command: string): void } } }
    ).chrome?.webview;
    if (!bridge) return;
    const openTarget = (event: Event) => {
      const target = (event as MessageEvent).data;
      if (target?.type === 'chat:links') {
        enableRoomLinks();
        return;
      }
      if (target?.type === 'chat:room') {
        setRoomLink(readRoomLink('#room/' + target.mode + '/' + target.roomId));
        return;
      }
      if (
        target?.type !== 'chat:mention' ||
        typeof target.roomId !== 'string' ||
        typeof target.messageId !== 'string'
      )
        return;
      setRoomLink(undefined);
      if (workspaceMode === 'live') visit('chat', target.roomId);
      else {
        switchWorkspace('live');
        setActiveRoomId(target.roomId);
      }
      setMentionTarget({ roomId: target.roomId, messageId: target.messageId });
      triggerRefresh();
    };
    bridge.addEventListener('message', openTarget);
    bridge.postMessage('chat:ready');
    return () => bridge.removeEventListener('message', openTarget);
  }, [workspaceMode, activeRoomId, tab, triggerRefresh]);

  // Subscribe to real-time Fetch SSE events
  useEffect(() => {
    return subscribeRoomEvents(
      (changes) => {
        const active = currentRoom.current;
        const sources = queueSources.current;
        setRefresh((state) => refreshViews(state, changes, active, sources));
      },
      (connected) => setConnection(connected ? 'online' : 'retrying'),
    );
  }, []);

  const activeRoom = rooms.find((r) => r.id === activeRoomId) ?? rooms[0] ?? null;

  const handleCreateRoom = async () => {
    if (!newRoomName.trim() || creating) return;
    const confirmUserNotification =
      workspaceMode === 'live' &&
      !exclusive &&
      !isolateHosts &&
      templates.some((t) => roles.includes(t.id) && t.product === 'antigravity');
    if (
      confirmUserNotification &&
      !confirm('房主或其他成员点名 Antigravity 角色时，允许以用户身份按该角色的模型和思考深度发送通知？')
    )
      return;
    lock(true);
    setCreationError('');
    try {
      const res = await api.createRoom({
        exclusive,
        isolateHosts,
        confirmUserNotification,
        roles: exclusive || isolateHosts ? [] : roles,
        version: versions.get(project),
        name: (exclusive ? '私聊 · ' : isolateHosts ? '隔离群 · ' : '') + newRoomName.trim(),
        projectName: project,
        mode: workspaceMode,
        bindingIds: newRoomBindings,
      });
      setShowNewRoomModal(false);
      setNewRoomName('');
      setNewRoomBindings([]);
      showResults(res.seats);
      visit('chat', res.room.id);
      triggerRefresh();
    } catch (e) {
      setCreationError((e as Error).message);
    } finally {
      lock(false);
    }
  };

  return (
    <NavigationContext.Provider
      value={{
        tab,
        pending: pendingApprovals,
        navigate: (key) => visit(key),
        back: () => (tab === 'settings' && past.length ? move(-1) : visit('chat')),
      }}
    >
      <div className="app-shell">
        {linkError && (
          <div className="room-notice" role="alert">
            {linkError}
          </div>
        )}
        <div className="signal-strip" aria-hidden="true">
          <svg width="6" height="100%" preserveAspectRatio="none">
            <rect width="6" height="100%" fill="#393735" />
            <rect width="6" height="29%" fill="#ed7546" />
            <svg y="29%" width="6" height="104" fill="#ed7546" overflow="visible">
              <path d="M0 -1H6V0L0 6Z" />
              {Array.from({ length: 12 }, (_, i) => (
                <path key={i} transform={'translate(0 ' + (4 + i * 8) + ')'} d="M6 0L0 6v4l6-6Z" />
              ))}
            </svg>
            <rect y="84%" width="6" height="13%" fill="#ed7546" />
          </svg>
        </div>
        <header className="titlebar">
          <div className="brand">
            <svg width="26" height="22" viewBox="0 0 26 22" fill="none" aria-hidden="true">
              <path fill="currentColor" d="M0 2h18v4H0zM0 9h12v4H0zM0 16h8v4H0z" />
              <path fill="#F4F0E5" d="M15 9h11v4H15z" />
            </svg>
            <span>AGENT CHAT</span>
          </div>
          <TitleTools
            back={past.length ? () => move(-1) : undefined}
            forward={future.length ? () => move(1) : undefined}
            updateVersion={updates.state?.relation === 'newer' ? updates.state.latest : undefined}
            onUpdate={() => {
              visit('settings');
              setSection('updates');
            }}
            tab={tab}
            connection={connection}
            live={workspaceMode === 'live'}
          />
          <WindowControls />
        </header>
        <div style={{ display: tab === 'chat' ? 'contents' : 'none' }}>
          <ChatView
            queueSources={queueSources}
            key={workspaceMode}
            requests={requests.filter((a) => a.roomId === activeRoomId)}
            rooms={rooms}
            activeRoomId={activeRoom?.id ?? ''}
            mentionTarget={mentionTarget}
            onMentionOpened={() => setMentionTarget(undefined)}
            onSelectRoom={(id) => visit('chat', id)}
            onOpenInvite={() => visit('sessions')}
            projects={projects}
            pinnedProjects={pinnedProjects}
            workspaceMode={workspaceMode}
            versions={versions}
            projectFolders={projectFolders}
            onOpenCreateRoom={(name) => {
              setProject(name);
              setNewRoomBindings([]);
              setShowNewRoomModal(true);
            }}
            refreshSignal={refresh.timeline}
            interactionSignal={refresh.interactions}
            deskSignal={refresh.desk}
            onMutated={triggerRefresh}
          />
        </div>

        <Suspense fallback={<p role="status">正在载入…</p>}>
          {tab === 'sessions' && (
            <SessionsView
              key={workspaceMode}
              workspaceMode={workspaceMode}
              activeRoom={activeRoom}
              onInvited={(rid) => {
                setActiveRoomId(rid);
                triggerRefresh();
              }}
              onCreateRoomWithBindings={(ids) => {
                setProject(activeRoom?.projectName ?? '默认项目');
                setNewRoomBindings(ids);
                setShowNewRoomModal(true);
              }}
              refreshSignal={refresh.sessions}
            />
          )}

          {tab === 'approvals' && (
            <ApprovalsView
              key={workspaceMode}
              workspaceMode={workspaceMode}
              refreshSignal={refresh.approvals}
              onMutated={triggerRefresh}
              onJumpToRoom={(rid) => {
                visit('chat', rid);
              }}
            />
          )}

          {tab === 'settings' && (
            <SettingsView
              key={workspaceMode}
              section={section}
              setSection={setSection}
              updates={updates}
              workspaceMode={workspaceMode}
              onChangeWorkspaceMode={switchWorkspace}
              onMutated={triggerRefresh}
            />
          )}
        </Suspense>
        {seatResults.length > 0 && (
          <div className="modal-backdrop">
            <div className="modal-box" role="dialog" aria-label="角色入群结果">
              <h2>角色入群结果</h2>
              {seatResults.map((s) => (
                <p key={s.title}>
                  {s.title} · {s.error || '已加入'}
                </p>
              ))}
              {seatResults.some((s) => s.error) && <p>若已创建原生对话，请到「未完成邀请」核对邀请。</p>}
              <button className="btn-primary" onClick={() => showResults([])}>
                完成
              </button>
            </div>
          </div>
        )}
        {showNewRoomModal && (
          <div className="modal-backdrop" onClick={() => !creating && setShowNewRoomModal(false)}>
            <div className="modal-box" onClick={(e) => e.stopPropagation()}>
              <h2>新建讨论群</h2>
              {creationError && (
                <p role="alert" style={{ color: 'var(--danger)' }}>
                  {creationError}
                </p>
              )}
              <label className="field">
                所属项目
                <select value={project} onChange={(e) => setProject(e.target.value)}>
                  {projects.map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                群名称
                <input
                  autoFocus
                  value={newRoomName}
                  onChange={(e) => setNewRoomName(e.target.value)}
                  placeholder="例如：订单幂等性评审"
                />
              </label>
              <p style={{ fontSize: 13, color: 'var(--dim)' }}>
                {newRoomBindings.length === 1 ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={exclusive}
                      onChange={(e) => setExclusive(e.target.checked)}
                    />{' '}
                    专用私聊 · 仅限未入群会话，绑定后不可再加入其他群。请选独立新对话，原窗口已有历史仍保留。
                  </label>
                ) : workspaceMode === 'live' && newRoomBindings.length > 1 ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={isolateHosts}
                      onChange={(e) => setIsolateHosts(e.target.checked)}
                    />{' '}
                    隔离群 · {newRoomBindings.length}{' '}
                    位成员。仅接受从未入群的对话，离群后也不能用于其他群。请选空白对话，原生历史和共享记忆仍保留。
                  </label>
                ) : (
                  <>初始携带已选会话：{newRoomBindings.length} 位（创建后随时可邀请同一产品的更多会话）</>
                )}
              </p>
              {!isolateHosts && !exclusive && templates.length > 0 && (
                <fieldset className="role-templates" disabled={creating}>
                  <legend>按角色新建对话 · 已选 {roles.length}</legend>
                  {templates.map((r) => (
                    <div key={r.id}>
                      <label>
                        <input
                          type="checkbox"
                          checked={roles.includes(r.id)}
                          onChange={(e) =>
                            selectRoles(e.target.checked ? [...roles, r.id] : roles.filter((x) => x !== r.id))
                          }
                        />
                        <span>
                          {r.title} · {r.product}
                          <small>
                            {[r.model || '默认模型', r.effort, r.roleNote].filter(Boolean).join(' · ')}
                          </small>
                        </span>
                      </label>
                      <button
                        type="button"
                        onClick={async () => {
                          if (!confirm('删除角色模板「' + r.title + '」？已有成员不受影响。')) return;
                          try {
                            const res = await apiFetch<{ roles: RoleTemplate[] }>(roleUrl + '&id=' + r.id, {
                              method: 'DELETE',
                            });
                            setTemplates(res.roles);
                            selectRoles(roles.filter((x) => x !== r.id));
                          } catch (e) {
                            setCreationError((e as Error).message);
                          }
                        }}
                      >
                        删除
                      </button>
                    </div>
                  ))}
                </fieldset>
              )}
              <div className="modal-actions">
                <button className="btn-outline" onClick={() => !creating && setShowNewRoomModal(false)}>
                  取消
                </button>
                <button
                  className="btn-primary"
                  disabled={creating || !newRoomName.trim()}
                  onClick={handleCreateRoom}
                >
                  {creating ? '正在创建…' : '创建讨论群'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </NavigationContext.Provider>
  );
}

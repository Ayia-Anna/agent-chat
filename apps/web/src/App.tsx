import {TitleTools} from './components/TitleTools';
import {WindowControls} from './components/WindowControls';
import type { ApprovalRecord } from '@agent-chat/shared';
import { useCallback, useEffect, useState } from 'react';
import { api, subscribeRoomEvents, type RoomWithMembers } from './api';
import { ChatView } from './components/ChatView';
import { SessionsView } from './components/SessionsView';
import { ApprovalsView } from './components/ApprovalsView';
import { TasksView } from './components/TasksView';
import { SettingsView } from './components/SettingsView';

import {NavigationContext,type TabKey} from './components/WorkspaceRail';

export function App() {
  type Place={tab:TabKey;room:string};
  const [past,setPast]=useState<Place[]>([]);
  const [future,setFuture]=useState<Place[]>([]);
  const [tab, setTab] = useState<TabKey>('chat');
  const [connection,setConnection]=useState<'connecting'|'online'|'retrying'>('connecting');
  const [workspaceMode, setWorkspaceMode] = useState<'demo' | 'live'>('live');
  const [projects,setProjects]=useState(['默认项目']);
  const [pinnedProjects,setPinnedProjects]=useState<string[]>([]);
  const [project,setProject]=useState('默认项目');
  const [rooms, setRooms] = useState<RoomWithMembers[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string>('');
  const [requests, setRequests] = useState<ApprovalRecord[]>([]);
  const pendingApprovals = requests.length;
  const [highlightMessageId, setHighlightMessageId] = useState<string | null>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [showNewRoomModal, setShowNewRoomModal] = useState(false);
  const [isolateHosts,setIsolateHosts]=useState(false);
  const [exclusive,setExclusive]=useState(false);
  const [creationError,setCreationError]=useState('');
  const [newRoomName, setNewRoomName] = useState('');
  const [newRoomBindings, setNewRoomBindings] = useState<string[]>([]);
  useEffect(()=>{
    setExclusive(false);setIsolateHosts(false);
    setCreationError('');
  },[newRoomBindings]);


  function visit(next:TabKey,room=activeRoomId,step:-1|0|1=0){
    if(next===tab && room===activeRoomId)return;
    const current={tab,room:activeRoomId};
    setPast(step<0?past.slice(0,-1):[...past.slice(-49),current]);
    setFuture(step<0?[...future,current]:step>0?future.slice(0,-1):[]);
    setHighlightMessageId(null);
    setActiveRoomId(room);
    setTab(next);
  }
  function move(step:-1|1){
    const target=(step<0?past:future).at(-1);
    if(target)visit(target.tab,target.room,step);
  }

  function switchWorkspace(next: 'demo' | 'live') {
    if (next === workspaceMode) return;
    setTab('chat');
    setPast([]);setFuture([]);
    setRooms([]);setProjects(['默认项目']);setPinnedProjects([]);setProject('默认项目');
    setActiveRoomId('');
    setNewRoomBindings([]);
    setNewRoomName('');
    setShowNewRoomModal(false);
    setRequests([]);
    setHighlightMessageId(null);
    setWorkspaceMode(next);
  }

  const triggerRefresh = useCallback(() => {
    setRefreshSignal((n) => n + 1);
  }, []);

  useEffect(() => {
    const controller=new AbortController();
    const {signal}=controller;
    api
      .listRooms(workspaceMode,signal)
      .then((res) => {
        if (signal.aborted) return;
        setRooms(res.rooms);setProjects(res.projects);
        setPinnedProjects(res.pinnedProjects ?? []);
        const validIds=new Set(res.rooms.map(r=>r.id));
        const available=(place:Place)=>!place.room||validIds.has(place.room);
        setPast(history=>history.every(available)?history:history.filter(available));
        setFuture(history=>history.every(available)?history:history.filter(available));
        setProject(name=>res.projects.includes(name)?name:'默认项目');
        setActiveRoomId(current=>res.rooms.some(r=>r.id===current)?current:res.rooms[0]?.id??'');
      })
      .catch(() => {});

    api
      .listApprovals(workspaceMode,signal)
      .then((res) => {
        if (signal.aborted) return;
        setRequests(res.approvals.filter((a) => a.status === 'pending'));
      })
      .catch(() => {});

    return () => {
      controller.abort();
    };
  }, [workspaceMode, refreshSignal]);

  // Subscribe to real-time Fetch SSE events
  useEffect(() => {
    return subscribeRoomEvents(triggerRefresh,connected=>setConnection(connected?'online':'retrying'));
  }, [triggerRefresh]);

  const activeRoom = rooms.find((r) => r.id === activeRoomId) ?? rooms[0] ?? null;

  const handleCreateRoom = async () => {
    if (!newRoomName.trim()) return;
    try{
    const res = await api.createRoom({
      exclusive,isolateHosts,
      name: (exclusive?'私聊 · ':isolateHosts?'隔离群 · ':'')+newRoomName.trim(),
      projectName: project,
      mode: workspaceMode,
      bindingIds: newRoomBindings,
      budgetTotal: 4,
    });
    setShowNewRoomModal(false);
    setNewRoomName('');
    setNewRoomBindings([]);
    visit('chat',res.room.id);
    triggerRefresh();
    }catch(e){setCreationError((e as Error).message)}
  };

  return (
    <NavigationContext.Provider value={{
      tab, pending:pendingApprovals,
      navigate:key=>visit(key),
      back:()=>tab==='settings'&&past.length?move(-1):visit('chat')
    }}>
    <div className="app-shell">
      <div className="signal-strip" aria-hidden="true">
        <svg width="6" height="100%" preserveAspectRatio="none">
          <rect width="6" height="100%" fill="#393735"/>
          <rect width="6" height="29%" fill="#ed7546"/>
          <svg y="29%" width="6" height="104" fill="#ed7546" overflow="visible">
            <path d="M0 -1H6V0L0 6Z"/>
            {Array.from({length:12},(_,i)=>(
              <path key={i} transform={'translate(0 '+(4+i*8)+')'} d="M6 0L0 6v4l6-6Z"/>
            ))}
          </svg>
          <rect y="84%" width="6" height="13%" fill="#ed7546"/>
        </svg>
      </div>
      <header className="titlebar">
        <button className="brand" aria-label="群聊" title="返回群聊" onClick={()=>visit('chat')}>
          <svg width="26" height="22" viewBox="0 0 26 22" fill="none" aria-hidden="true">
            <path fill="currentColor" d="M0 2h18v4H0zM0 9h12v4H0zM0 16h8v4H0z"/>
            <path fill="#F4F0E5" d="M15 9h11v4H15z"/>
          </svg>
          <span>AGENT CHAT</span>
        </button>
        <TitleTools back={past.length?()=>move(-1):undefined} forward={future.length?()=>move(1):undefined}
          tab={tab} connection={connection} live={workspaceMode==='live'}/>
        <WindowControls/>
      </header>
      <div style={{ display: tab === 'chat' ? 'contents' : 'none' }}>
        <ChatView key={workspaceMode} requests={requests.filter(a=>a.roomId===activeRoomId)}
          rooms={rooms}
          activeRoomId={activeRoom?.id ?? ''}
          onSelectRoom={id=>visit('chat',id)}
          onOpenInvite={() => visit('sessions')}
          projects={projects} pinnedProjects={pinnedProjects} workspaceMode={workspaceMode}
          onOpenCreateRoom={(name) => {
            setProject(name);
            setNewRoomBindings([]);
            setShowNewRoomModal(true);
          }}
          highlightMessageId={highlightMessageId}
          onClearHighlight={() => setHighlightMessageId(null)}
          refreshSignal={refreshSignal}
          onMutated={triggerRefresh}
        />
      </div>

      {tab === 'sessions' && (
        <SessionsView key={workspaceMode}
          workspaceMode={workspaceMode}
          activeRoom={activeRoom}
          onInvited={(rid) => {
            setActiveRoomId(rid);
            triggerRefresh();
          }}
          onCreateRoomWithBindings={(ids) => {
            setProject(activeRoom?.projectName??'默认项目');
            setNewRoomBindings(ids);
            setShowNewRoomModal(true);
          }}
          refreshSignal={refreshSignal}
        />
      )}

      {tab === 'approvals' && (
        <ApprovalsView key={workspaceMode}
          workspaceMode={workspaceMode}
          refreshSignal={refreshSignal}
          onMutated={triggerRefresh}
          onJumpToRoom={(rid) => {
            visit('chat',rid);
          }}
        />
      )}

      {tab === 'tasks' && (
        <TasksView key={workspaceMode}
          workspaceMode={workspaceMode}
          refreshSignal={refreshSignal}
          onMutated={triggerRefresh}
          onJumpToMessage={(rid, mid) => {
            visit('chat',rid);
            setHighlightMessageId(mid);
          }}
        />
      )}

      {tab === 'settings' && (
        <SettingsView key={workspaceMode}
          workspaceMode={workspaceMode}
          onChangeWorkspaceMode={switchWorkspace}
          onMutated={triggerRefresh}
        />
      )}

      {showNewRoomModal && (
        <div className="modal-backdrop" onClick={() => setShowNewRoomModal(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h2>新建讨论群</h2>
            {creationError&&<p role="alert" style={{color:'var(--danger)'}}>{creationError}</p>}
            <label className="field">所属项目<select value={project} onChange={e=>setProject(e.target.value)}>
              {projects.map(p=><option key={p}>{p}</option>)}</select></label>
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
              {newRoomBindings.length===1?<label><input type="checkbox" checked={exclusive} onChange={e=>setExclusive(e.target.checked)}/> 专用私聊 · 仅限未入群会话，绑定后不可再加入其他群。请选独立新对话，原窗口已有历史仍保留。</label>:
              workspaceMode==='live'&&newRoomBindings.length>1?<label><input type="checkbox" checked={isolateHosts} onChange={e=>setIsolateHosts(e.target.checked)}/> 隔离群 · {newRoomBindings.length} 位成员。仅接受从未入群的对话，离群后也不能用于其他群。请选空白对话，原生历史和共享记忆仍保留。</label>:
              <>初始携带已选会话：{newRoomBindings.length} 位（创建后随时可邀请同一产品的更多会话）</>}
            </p>
            <div className="modal-actions">
              <button className="btn-outline" onClick={() => setShowNewRoomModal(false)}>
                取消
              </button>
              <button className="btn-primary" disabled={!newRoomName.trim()} onClick={handleCreateRoom}>
                创建讨论群
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
    </NavigationContext.Provider>
  );
}

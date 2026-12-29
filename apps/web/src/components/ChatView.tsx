import { useCallback, useMemo, useEffect, useState } from 'react';
import { type ApprovalRecord, type MessageRecord, type RoomMemberRecord } from '@agent-chat/shared';
import { api, type RoomWithMembers } from '../api';
import { MemberPanel, type Anchor } from './MemberPanel';
import { People, ModelSettings } from './Rails';
import { Projects } from './Projects';
import { useRoomTimeline } from './useRoomTimeline';
import { useRoomInteractions } from './useRoomInteractions';
import { ChatComposer } from './ChatComposer';
import { MessageActions } from './MessageActions';
import { MessageTimeline } from './MessageTimeline';
import { Icon } from './Icon';
import { RoomSurface } from './RoomSurface';
import { Budget, RoomDesk } from './RoomDesk';
import { WorkspaceRail } from './WorkspaceRail';
import { useChatDraft } from './useChatDraft';
interface ChatViewProps {
  queueSources: { current: Set<string> };
  requests: ApprovalRecord[];
  rooms: RoomWithMembers[];
  activeRoomId: string;
  mentionTarget?: { roomId: string; messageId: string };
  onMentionOpened: () => void;
  onSelectRoom: (roomId: string) => void;
  onOpenInvite: () => void;
  projects: string[];
  pinnedProjects: string[];
  versions: ReadonlyMap<string, import('../api').ProjectVersion>;
  projectFolders: ReadonlyMap<string, string[]>;
  workspaceMode: 'demo' | 'live';
  onOpenCreateRoom: (project: string) => void;
  refreshSignal: number;
  interactionSignal: number;
  deskSignal: number;
  onMutated: () => void;
}

export function ChatView(props: ChatViewProps) {
  const { rooms, activeRoomId, onSelectRoom, onOpenInvite, onOpenCreateRoom, refreshSignal, onMutated } =
    props;

  const activeRoom = rooms.find((r) => r.id === activeRoomId);
  const projectName = activeRoom?.projectName ?? '默认项目';
  const timeline = useRoomTimeline(activeRoomId, refreshSignal, activeRoom);
  const sources = props.queueSources;
  useEffect(() => {
    const next = new Set<string>();
    for (const message of timeline.messages)
      for (const delivery of message.deliveries ?? []) {
        if (delivery.blockedByRoomId && delivery.blockedByRoomId !== activeRoomId)
          next.add(delivery.blockedByRoomId);
      }
    sources.current = next;
    return () => {
      sources.current = new Set();
    };
  }, [sources, timeline.messages, activeRoomId]);
  const interactions = useRoomInteractions(
    props.workspaceMode === 'live' ? activeRoomId : '',
    props.interactionSignal,
    refreshSignal,
  );
  useEffect(() => {
    if (!props.mentionTarget || props.mentionTarget.roomId !== activeRoomId) return;
    timeline.go({ aroundId: props.mentionTarget.messageId });
    props.onMentionOpened();
  }, [props.mentionTarget, activeRoomId]);
  const { room, members } = timeline;
  const agentMembers = useMemo(() => members.filter((m) => m.memberType === 'agent'), [members]);

  const [drawer, showDrawer] = useState('');

  const state = useChatDraft(activeRoomId, timeline, agentMembers, onMutated);
  const { drop, quote, insertMention, selectedTargets, setErrorMsg, addingBudget, handleBudgetPlus } = state;
  const [inspectMember, setInspectMember] = useState<RoomMemberRecord | null>(null);
  const [anchor, setAnchor] = useState<Anchor>({ x: 0, y: 0 });
  const inspect = useCallback((m: RoomMemberRecord, pos: Anchor) => {
    setAnchor(pos);
    setInspectMember(m);
    showDrawer('');
  }, []);
  const [actionMsg, setActionMsg] = useState<MessageRecord | null>(null);
  const openMember = useCallback(
    (id: string, x: number, y: number) => {
      if (id === '__all__') return;
      const seat = members.find((m) => m.memberId === id && !m.leftAt);
      if (seat) inspect(seat, { x, y });
      else setErrorMsg('该成员已离群');
    },
    [members, inspect, setErrorMsg],
  );
  useEffect(() => {
    setActionMsg(null);
    setInspectMember(null);
  }, [activeRoomId]);
  return (
    <div className={'workspace chat-workspace ' + drawer}>
      {drawer && <button className="rail-mask" aria-label="关闭侧栏" onClick={() => showDrawer('')} />}
      <WorkspaceRail projects close={() => showDrawer('')}>
        <Projects
          names={props.projects}
          pinnedProjects={props.pinnedProjects}
          versions={props.versions}
          projectFolders={props.projectFolders}
          rooms={rooms}
          active={activeRoomId}
          mode={props.workspaceMode}
          refresh={onMutated}
          select={(id) => {
            onSelectRoom(id);
            showDrawer('');
          }}
          create={(p) => {
            onOpenCreateRoom(p);
            showDrawer('');
          }}
        />
      </WorkspaceRail>
      <RoomSurface>
        <header className="room-overview">
          {room && room.id === activeRoomId && (
            <>
              <div className="room-heading">
                <div className="room-context">
                  <Icon name="folder" />
                  <span title={room.projectName}>{room.projectName}</span>
                  <Icon name="right" size={14} />
                  <h1 title={room.name}>{room.name}</h1>
                  <small data-status={room.status}>
                    {{ active: '进行中', paused: '已暂停', stopped: '已停止' }[room.status]}
                  </small>
                </div>
              </div>
              {room.status === 'stopped' && (
                <button className="btn-outline" onClick={() => api.resumeRoom(room.id).then(onMutated)}>
                  开启新轮次
                </button>
              )}
              <Budget key={room.id} room={room} busy={addingBudget} add={handleBudgetPlus} />
            </>
          )}
        </header>
        <section className="content-pane" {...drop}>
          <nav className="rail-nav">
            <button onClick={() => showDrawer('show-projects')}>☰ 项目</button>
            <button onClick={() => showDrawer('show-people')}>群聊成员 ›</button>
          </nav>
          {!activeRoomId ? (
            <div className="empty-chat">
              <h2>还没有群聊</h2>
              <button className="btn-primary" onClick={() => onOpenCreateRoom('默认项目')}>
                ＋ 新建群聊
              </button>
            </div>
          ) : (
            <>
              <MessageTimeline
                timeline={timeline}
                interactions={interactions}
                quote={quote}
                setActionMsg={setActionMsg}
                openMember={openMember}
                onMutated={onMutated}
              />
              <ChatComposer state={state} openMember={openMember} />
            </>
          )}
        </section>
        <aside className="sidebar people">
          <People
            key={activeRoomId}
            room={activeRoomId}
            projectName={projectName}
            version={props.versions.get(projectName)!}
            folders={props.projectFolders.get(projectName) ?? []}
            members={agentMembers}
            targets={selectedTargets}
            mode={props.workspaceMode}
            toggle={(id) => insertMention(id)}
            directory={onOpenInvite}
            refresh={onMutated}
            inspect={inspect}
          />
          {room && room.id === activeRoomId && (
            <div className="desk" aria-label="群聊工具与设置">
              <RoomDesk
                key={room.id}
                room={room}
                members={agentMembers}
                folders={props.projectFolders.get(room.projectName) ?? []}
                requests={props.requests}
                refresh={props.deskSignal}
                changed={onMutated}
              />
            </div>
          )}
        </aside>
      </RoomSurface>

      {inspectMember && room && (
        <MemberPanel
          live={room.mode === 'live'}
          seat={inspectMember}
          anchor={anchor}
          close={() => setInspectMember(null)}
          refresh={onMutated}
          modelTab={
            <ModelSettings seat={inspectMember} done={() => setInspectMember(null)} refresh={onMutated} />
          }
        />
      )}

      {actionMsg && room && (
        <MessageActions
          key={actionMsg.id}
          actionMsg={actionMsg}
          room={room}
          rooms={rooms}
          close={() => setActionMsg(null)}
          onMutated={onMutated}
          onSelectRoom={onSelectRoom}
        />
      )}
    </div>
  );
}

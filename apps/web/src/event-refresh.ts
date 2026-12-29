import type { RoomEventRecord } from '@agent-chat/shared';

export type Change = Pick<RoomEventRecord, 'roomId' | 'eventType'>;

export function parseChange(frame: string): Change | null {
  const data = frame.split('\n').find((line) => line.startsWith('data:'));
  if (data) {
    try {
      const { roomId, eventType } = JSON.parse(data.slice(5));
      if (typeof eventType === 'string' && (roomId === null || typeof roomId === 'string'))
        return { roomId, eventType };
    } catch {
      /* A malformed event must not leave the view stale. */
    }
  }
  return null;
}

export const initialRefresh = { rooms: 0, timeline: 0, desk: 0, approvals: 0, sessions: 0, interactions: 0 };
type RefreshState = typeof initialRefresh;
type Scope = keyof RefreshState;
const all = Object.keys(initialRefresh) as Scope[];

function scopes({ roomId, eventType }: Change, active: string): Scope[] {
  const current = roomId === active;
  switch (eventType) {
    case 'interaction.updated':
      return current ? ['rooms', 'interactions'] : ['rooms'];
    case 'turn.started':
    case 'delivery.reviewed':
    case 'delivery.updated':
      return current ? ['timeline'] : [];
    case 'message.created':
      return current ? ['rooms', 'timeline'] : ['rooms'];
    case 'room.updated':
      return current ? ['rooms', 'timeline', 'interactions'] : ['rooms'];
    case 'room.stopped':
    case 'member.left':
    case 'member.updated':
    case 'member.joined':
      return current ? all : ['rooms', 'approvals', 'sessions'];
    case 'approval.expired':
    case 'approval.created':
    case 'approval.resolved':
      return ['approvals'];
    case 'dispatch.updated':
      return roomId === null || current ? ['desk'] : [];
    case 'worktree.updated':
      return current ? ['desk'] : [];
    case 'room.created':
    case 'room.deleted':
      return ['rooms', 'sessions', 'approvals'];
    case 'project.created':
      return ['rooms'];
    case 'project.updated':
      return ['rooms', 'timeline', 'desk'];
    case 'pairing.claimed':
    case 'pairing.confirmed':
      return ['sessions'];
    default:
      // Includes stream.reset, workspace reset and global configuration changes.
      return all;
  }
}

// A fresh connection, a local mutation or an undecodable event uses null.
// Collapse a burst into one request per affected view.
export function refreshViews(
  state: RefreshState,
  changes: Change[] | null,
  active: string,
  sources?: ReadonlySet<string>,
): RefreshState {
  const dirty = new Set(changes ? changes.flatMap((change) => scopes(change, active)) : all);
  if (
    sources?.size &&
    changes?.some(
      (c) =>
        c.roomId &&
        sources.has(c.roomId) &&
        [
          'delivery.updated',
          'delivery.reviewed',
          'message.created',
          'room.updated',
          'member.updated',
          'room.stopped',
          'room.deleted',
        ].includes(c.eventType),
    )
  )
    dirty.add('timeline');
  if (!dirty.size) return state;
  const next = { ...state };
  for (const key of dirty) next[key]++;
  return next;
}

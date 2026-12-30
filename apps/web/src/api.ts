import { parseChange, type Change } from './event-refresh';
import type {
  ApprovalRecord,
  ModelOption,
  BindingRecord,
  ConnectorStatusRecord,
  DeliveryRecord,
  InteractionAnswer,
  InteractionRecord,
  DiscussionMode,
  MessageRecord,
  PairingRecord,
  ProductId,
  RoomMemberRecord,
  RoomRecord,
} from '@agent-chat/shared';

export interface RoomWithMembers extends RoomRecord {
  members: RoomMemberRecord[];
  pendingQuestions?: number;
  messageCount: number;
  pinned: boolean;
}

export interface RoleTemplate {
  id: string;
  title: string;
  roleNote: string;
  product: ProductId;
  model?: string;
  effort?: string;
}
export interface NewSessionProfile {
  capabilities?: {
    userNotification?: boolean;
    maxRoots: number | null;
    modelTiming: string;
    recovery: string;
    projectStrategy: string;
  };
  options: (ModelOption & { label?: string })[];
  detail: string;
  prepare?: boolean;
  model?: string;
}

export type ProjectVersion = { projectId: string; revision: number };

interface NewSessionRequest extends ProjectVersion {
  confirmUserNotification?: boolean;
  roleNote?: string;
  product: ProductId;
  title?: string;
  model?: string;
  effort?: string;
  requestId: string;
  projectName: string;
  folders: string[];
}

let cachedToken: string | null = null;

let booting: Promise<string> | undefined;

export function bootstrapSession(): Promise<string> {
  return (booting ??= loadToken().finally(() => {
    booting = undefined;
  }));
}

async function loadToken(): Promise<string> {
  if (cachedToken) return cachedToken;
  const res = await fetch('/v1/bootstrap', { credentials: 'include' });
  if (!res.ok) throw new Error(`Bootstrap failed (${res.status})`);
  const data = (await res.json()) as { token: string };
  cachedToken = data.token;
  return cachedToken;
}

export async function apiFetch<T>(url: string, init?: RequestInit, retryAuth = true): Promise<T> {
  const token = await bootstrapSession();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (init?.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, { ...init, headers, credentials: 'include' });
  if (res.status === 401 && retryAuth) {
    if (cachedToken === token) cachedToken = null;
    return apiFetch<T>(url, init, false);
  }
  const data = (
    res.status === 204
      ? {}
      : await res.json().catch((error) => {
          if (res.ok || init?.signal?.aborted) throw error;
          return {};
        })
  ) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export async function fileBlob(
  id: string,
  retry = true,
  resource: 'files' | 'avatars' = 'files',
): Promise<Blob> {
  const token = await bootstrapSession();
  const res = await fetch('/v1/' + resource + '/' + id, { headers: { Authorization: 'Bearer ' + token } });
  if (res.status === 401 && retry) {
    if (cachedToken === token) cachedToken = null;
    return fileBlob(id, false, resource);
  }
  if (!res.ok) throw Error('附件读取失败');
  return res.blob();
}

export const api = {
  createProject: (name: string, mode: RoomRecord['mode'], folders: string[]) =>
    apiFetch('/v1/projects', { method: 'POST', body: JSON.stringify({ name, mode, folders }) }),
  changeProject: (
    mode: RoomRecord['mode'],
    name: string,
    change: ({ newName: string } | { pinned: boolean } | { folders: string[] }) & ProjectVersion,
  ) => apiFetch('/v1/projects', { method: 'PATCH', body: JSON.stringify({ mode, name, ...change }) }),
  deleteProject: (
    mode: RoomRecord['mode'],
    name: string,
    version: ProjectVersion,
    deleteRoomIds?: string[],
  ) =>
    apiFetch('/v1/projects', {
      method: 'DELETE',
      body: JSON.stringify({ mode, name, ...version, deleteRoomIds }),
    }),
  changeRoom: (
    mode: RoomRecord['mode'],
    id: string,
    change: { name: string } | { pinned: boolean } | { projectName: string } | null,
  ) =>
    apiFetch('/v1/rooms/' + encodeURIComponent(id), {
      method: change ? 'PATCH' : 'DELETE',
      body: JSON.stringify({ mode, ...change }),
    }),
  profile: (member: RoomMemberRecord, change?: object) =>
    apiFetch<{
      kind: 'demo' | 'readonly' | 'codex' | 'opencode' | 'antigravity';
      options: ModelOption[];
      member: RoomMemberRecord;
    }>(
      '/v1/rooms/' + member.roomId + '/members/' + member.memberId + '/model',
      change ? { method: 'PATCH', body: JSON.stringify(change) } : undefined,
    ),
  copyRoom: (room: RoomWithMembers, format: 'directory' | 'markdown') =>
    apiFetch<{ text: string }>(
      '/v1/rooms/' + encodeURIComponent(room.id) + '/copy?mode=' + room.mode + '&format=' + format,
    ),
  listRooms: (mode: 'demo' | 'live', signal?: AbortSignal) =>
    apiFetch<{
      rooms: RoomWithMembers[];
      projects: string[];
      pinnedProjects: string[];
      projectVersions: Record<string, ProjectVersion>;
      projectFolders: Record<string, string[]>;
    }>(`/v1/rooms?mode=${mode}`, { signal }),
  createRoom: (body: {
    roles?: string[];
    confirmUserNotification?: boolean;
    version?: ProjectVersion;
    name: string;
    projectName: string;
    mode: 'demo' | 'live';
    bindingIds: string[];
    exclusive?: boolean;
    isolateHosts?: boolean;
    budgetTotal?: number;
  }) =>
    apiFetch<{ room: RoomWithMembers; seats: { title: string; error?: string }[] }>('/v1/rooms', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  openCodeAccess: (method = 'GET', body?: object) =>
    apiFetch<{ endpoint: string; configured: boolean }>('/v1/opencode/access', {
      method,
      body: body && JSON.stringify(body),
    }),
  reviewDelivery: ({ roomId, id, state, updatedAt }: DeliveryRecord, action: 'close' | 'adopt' | 'release') =>
    apiFetch<{ ok: boolean }>(`/v1/rooms/${roomId}/deliveries/${id}/review`, {
      method: 'POST',
      body: JSON.stringify({ action, state, updatedAt }),
    }),
  retrySubmit: (id: string, updatedAt: string) =>
    apiFetch<{ ok: true }>(
      `/v1/deliveries/${id}/retry-submit`,
      { method: 'POST', body: JSON.stringify({ updatedAt }) },
      false,
    ),
  retryNotice: (id: string, attemptCount: number) =>
    apiFetch<{ ok: boolean }>(
      `/v1/deliveries/${id}/retry-notice`,
      { method: 'POST', body: JSON.stringify({ attemptCount, confirmed: true }) },
      false,
    ),
  recheckReply: (id: string) =>
    apiFetch<{ ok: true; detail: string }>(`/v1/deliveries/${encodeURIComponent(id)}/recheck`, {
      method: 'POST',
      body: '{}',
    }),
  roomInteractions: (roomId: string, signal: AbortSignal) =>
    apiFetch<{ interactions: InteractionRecord[] }>(`/v1/rooms/${encodeURIComponent(roomId)}/interactions`, {
      signal,
    }),
  answerInteraction: (id: string, answer: InteractionAnswer) =>
    apiFetch<{ ok: true }>(`/v1/interactions/${encodeURIComponent(id)}/answer`, {
      method: 'POST',
      body: JSON.stringify(answer),
    }),
  openInteraction: (id: string) =>
    apiFetch<{ ok: true }>(`/v1/interactions/${encodeURIComponent(id)}/open`, {
      method: 'POST',
      body: '{}',
    }),
  getRoomMessages: (roomId: string, query = '', signal?: AbortSignal) =>
    apiFetch<{
      room: RoomRecord;
      members: RoomMemberRecord[];
      messages: MessageRecord[];
      latestSeq: number;
      deliveryUpdates: Record<string, MessageRecord['deliveries']>;
      reservationUpdates: Record<string, MessageRecord['reservations']>;
    }>(`/v1/rooms/${roomId}/messages${query}`, { signal }),
  sendMessage: (
    roomId: string,
    body: {
      text: string;
      mode: DiscussionMode;
      deliveryMode?: 'steer' | 'queue';
      responderMemberIds: string[];
      visibleToMemberIds?: string[];
      replyToMessageId?: string | null;
      idempotencyKey: string;
      inlineFiles?: boolean;
      attachments?: { name: string; data: string }[];
      inline?: boolean;
      mentions?: import('@agent-chat/shared').MentionToken[];
    },
  ) =>
    apiFetch<{
      ok: boolean;
      message?: MessageRecord;
      error?: string;
      shortfall?: number;
      warnings?: string[];
    }>(`/v1/rooms/${roomId}/messages`, { method: 'POST', body: JSON.stringify(body) }),
  pauseRoom: (roomId: string) => apiFetch(`/v1/rooms/${roomId}/pause`, { method: 'POST' }),
  resumeRoom: (roomId: string) => apiFetch(`/v1/rooms/${roomId}/resume`, { method: 'POST' }),
  stopRoom: (roomId: string) =>
    apiFetch<{ ok: boolean; cancelled: number; externalWarnings: string[] }>(`/v1/rooms/${roomId}/stop`, {
      method: 'POST',
    }),
  addBudget: (roomId: string, delta: number | 'fill') =>
    apiFetch(`/v1/rooms/${roomId}/budget`, {
      method: 'POST',
      body: JSON.stringify(delta === 'fill' ? { fill: true } : { delta }),
    }),
  setBudgetLimit: (roomId: string, budgetTotal: number | null) =>
    apiFetch(`/v1/rooms/${roomId}/budget`, { method: 'PATCH', body: JSON.stringify({ budgetTotal }) }),
  addMembers: (roomId: string, bindingIds: string[]) =>
    apiFetch<{ results: Array<{ bindingId: string; status: string }>; members: RoomMemberRecord[] }>(
      `/v1/rooms/${roomId}/members`,
      { method: 'POST', body: JSON.stringify({ bindingIds }) },
    ),
  newSessionOptions: (roomId: string, product: ProductId, signal: AbortSignal) =>
    apiFetch<NewSessionProfile>(
      `/v1/rooms/${encodeURIComponent(roomId)}/new-session?product=${encodeURIComponent(product)}`,
      { signal },
    ),
  prepareSessionMember: (roomId: string, body: NewSessionRequest) =>
    apiFetch<NewSessionProfile>(`/v1/rooms/${encodeURIComponent(roomId)}/new-session`, {
      method: 'POST',
      body: JSON.stringify({ ...body, prepare: true }),
    }),
  createSessionMember: (roomId: string, body: NewSessionRequest) =>
    apiFetch<{ member: RoomMemberRecord }>(`/v1/rooms/${encodeURIComponent(roomId)}/new-session`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  sessionRules: (seat: RoomMemberRecord, blocked?: boolean) =>
    apiFetch<{ blocked: boolean; external: boolean }>(
      '/v1/rooms/' + seat.roomId + '/members/' + seat.memberId + '/opencode-rules',
      blocked === undefined
        ? undefined
        : { method: 'PATCH', body: JSON.stringify({ blocked, confirmed: true }) },
    ),
  updateMember: (
    roomId: string,
    memberId: string,
    patch: {
      displayName?: string;
      paused?: boolean;
      muted?: boolean;
      avatar?: string;
      toolScope?: string;
      isManager?: boolean;
      allowExports?: boolean;
      allowNativeOutput?: boolean;
      autoApprove?: string[];
    },
  ) => apiFetch(`/v1/rooms/${roomId}/members/${memberId}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  removeMember: (roomId: string, memberId: string) =>
    apiFetch<{ ok: boolean; cancelledDeliveries: number }>(`/v1/rooms/${roomId}/members/${memberId}`, {
      method: 'DELETE',
    }),
  stopWorkspace: (mode: 'live' | 'demo') =>
    apiFetch<{ stopped: number; externalWarnings: string[] }>('/v1/desktop', {
      method: 'POST',
      body: JSON.stringify({ mode, confirmed: true, action: 'stop' }),
    }),
  revokeBinding: (id: string) => apiFetch('/v1/bindings/' + encodeURIComponent(id), { method: 'DELETE' }),
  listCandidates: (mode: 'demo' | 'live') =>
    apiFetch<{ bindings: BindingRecord[] }>(`/v1/candidates?mode=${mode}`),
  discoverCandidates: (product: ProductId, projectPath?: string) =>
    apiFetch<{ discovered: number; bindings: BindingRecord[] }>('/v1/candidates/discover', {
      method: 'POST',
      body: JSON.stringify({ product, projectPath }),
    }),
  pairing: (code: string) => apiFetch<{ pairing: PairingRecord }>(`/v1/pairings/${encodeURIComponent(code)}`),
  createPairing: (product: ProductId, projectPath?: string) =>
    apiFetch<{ pairing: PairingRecord }>('/v1/pairings', {
      method: 'POST',
      body: JSON.stringify({ product, projectPath }),
    }),
  claimPairing: (
    code: string,
    body: { product: ProductId; nativeSessionId: string; nativeTitle: string; projectPath: string },
  ) =>
    apiFetch<{ ok: boolean; pairing: PairingRecord }>(`/v1/pairings/${encodeURIComponent(code)}/claim`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  confirmPairing: (code: string) =>
    apiFetch<{ ok: boolean; binding: BindingRecord }>(`/v1/pairings/${encodeURIComponent(code)}/confirm`, {
      method: 'POST',
    }),
  listApprovals: (mode: 'demo' | 'live', signal?: AbortSignal) =>
    apiFetch<{ approvals: ApprovalRecord[] }>(`/v1/approvals?mode=${mode}`, { signal }),
  resolveApproval: (id: string, decision: 'allowed' | 'denied', note?: string) =>
    apiFetch(`/v1/approvals/${id}/resolve`, { method: 'POST', body: JSON.stringify({ decision, note }) }),
  listConnectors: (mode: 'demo' | 'live') =>
    apiFetch<{ connectors: ConnectorStatusRecord[] }>(`/v1/connectors?mode=${mode}`),
  updateConnector: (product: ProductId, enabled: boolean, mode: 'demo' | 'live') =>
    apiFetch(`/v1/connectors/${product}?mode=${mode}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  exportSanitized: (mode: 'demo' | 'live') =>
    apiFetch<Record<string, unknown>>(`/v1/export/sanitized?mode=${mode}`),
  resetDemo: () => apiFetch('/v1/demo/reset', { method: 'POST' }),
};

/**
 * Authenticated Fetch SSE subscription (Section 11: never leaks Bearer token in URL!).
 */
export function subscribeRoomEvents(
  onEvent: (changes: Change[] | null) => void,
  onConnection?: (connected: boolean) => void,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let delay = 500;
  // This stream invalidates snapshots. Re-read once on every connection rather
  // than replaying the entire event log on each mount.
  const pending = new Map<string, Change>();
  let reset = false;
  const invalidate = (change: Change | null) => {
    if (signal.aborted) return;
    if (!change) reset = true;
    else if (!reset) pending.set(change.eventType + '/' + change.roomId, change);
    refresh ??= setTimeout(() => {
      refresh = undefined;
      onEvent(reset ? null : [...pending.values()]);
      pending.clear();
      reset = false;
    }, 75);
  };
  async function connect() {
    try {
      const token = await bootstrapSession();
      const res = await fetch('/v1/rooms/all/events?after=latest', {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });
      if (res.status === 401 && cachedToken === token) cachedToken = null;
      if (!res.ok || !res.body) return;
      if (!signal.aborted) onConnection?.(true);
      invalidate(null);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        delay = 500;
        const frames = (buffer + value).split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) if (/^event:/m.test(frame)) invalidate(parseChange(frame));
      }
    } catch {
      // Service restart or component unmount.
    } finally {
      if (!signal.aborted) {
        onConnection?.(false);
        timer = setTimeout(connect, delay);
        delay = Math.min(10_000, delay * 2);
      }
    }
  }
  void connect();
  return () => {
    controller.abort();
    clearTimeout(timer);
    clearTimeout(refresh);
  };
}

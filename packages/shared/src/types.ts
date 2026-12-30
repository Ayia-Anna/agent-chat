export type ProductId =
  | 'codex'
  | 'antigravity'
  | 'opencode'
  | 'deepseek-harness'
  | 'kimi-code'
  | 'claude-code'
  | 'copilot'
  | 'cursor'
  | 'mock';

export type MemberOrigin = 'original' | 'imported_copy' | 'new_session';

export type OnlineState = 'auto_reply' | 'deliver_only' | 'manual_collect' | 'waiting_human' | 'offline';

export type CapabilityLevel = 'verified' | 'unverified' | 'unsupported';

export interface CapabilityDeclaration {
  discover: 'list' | 'pair' | 'manual';
  deliver: 'queue' | 'app_server' | 'sidecar' | 'http_v2' | 'acp' | 'mcp_inbox' | 'mock';
  wake: CapabilityLevel;
  reply: 'native_turn' | 'explicit_mcp' | 'hook_transcript' | 'http_poll' | 'acp_stream' | 'mock';
  stream: boolean;
  cancel: 'protocol' | 'queue_only' | 'manual';
  idempotentSend: boolean;
  toolIsolation: 'room_sandbox' | 'host_policy' | 'unknown';
}

export interface NativeSessionKeyParts {
  product: ProductId;
  storeLocator: string;
  accountScope: string;
  storeNamespace: string;
  nativeSessionId: string;
}

export interface BindingRecord {
  id: string;
  nativeSessionKey: string;
  product: ProductId;
  surface: string;
  storeLocator: string;
  accountScope: string;
  storeNamespace: string;
  nativeSessionId: string;
  sessionTail: string;
  projectPath: string;
  nativeTitle: string;
  displayName: string;
  origin: MemberOrigin;
  onlineState: OnlineState;
  capabilities: CapabilityDeclaration;
  bindingEpoch: number;
  status: 'active' | 'revoked' | 'stale';
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RoomRecord {
  id: string;
  projectName: string;
  name: string;
  description: string;
  mode: 'demo' | 'live';
  status: 'active' | 'paused' | 'stopped';
  budgetTotal: number;
  budgetFollowsDefault: boolean;
  budgetRemaining: number;
  deadlineAt: string | null;
  activeTopicId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoomMemberRecord {
  model?: string;
  effort?: string;
  modelOverride?: string;
  effortOverride?: string;
  memberId: string;
  roomId: string;
  memberType: 'human' | 'agent';
  nativeSessionKey: string | null;
  bindingId: string | null;
  product: ProductId | 'human';
  displayName: string;
  avatarColor: string;
  roleNote: string;
  origin: MemberOrigin | 'human';
  onlineState: OnlineState;
  avatar?: string;
  isManager?: boolean;
  toolScope?: 'reply' | 'read' | 'collaborate';
  allowExports?: boolean;
  allowNativeOutput?: boolean;
  autoApprove?: string[];
  toolPermissionLabel: string;
  muted: boolean;
  paused: boolean;
  canWrite: boolean;
  visibleFromSeq: number;
  joinedAt: string;
  leftAt: string | null;
  // Joined from binding when present
  sessionTail?: string;
  nativeTitle?: string;
  projectPath?: string;
  bindingEpoch?: number;
  capabilities?: CapabilityDeclaration;
  speechCount?: number;
}

export type DiscussionMode = 'mention' | 'debate' | 'independent' | 'roundtable' | 'post_only';

export type DeliveryState =
  | 'recorded'
  | 'pending'
  | 'submitting'
  | 'accepted'
  | 'running'
  | 'candidate'
  | 'published'
  | 'queued_not_woken'
  | 'waiting_approval'
  | 'ambiguous'
  | 'unknown_submit'
  | 'cancelled'
  | 'failed';

export interface Attachment {
  path?: string;
  id: string;
  name: string;
  mime: string;
  size: number;
}
export interface ModelOption {
  id: string;
  efforts: string[];
  defaultEffort?: string;
}
export interface MentionToken {
  start: number;
  label: string;
  memberId: string;
  automatic?: boolean;
}

// A sequential speaker has no delivery until the previous speaker finishes.
export interface SpeakerReservation {
  memberId: string;
  displayName: string;
  order: number;
  status: 'reserved' | 'released' | 'budget_exhausted';
}

export interface MessageRecord {
  mentions?: MentionToken[];
  attachments?: Attachment[];
  id: string;
  roomId: string;
  seq: number;
  topicId: string | null;
  roundId: string | null;
  fromMemberId: string;
  fromDisplayName: string;
  fromProduct: ProductId | 'human';
  fromAvatarColor: string;
  fromSessionTail?: string;
  visibleTo: string[];
  audience?: 'all' | 'named' | 'self' | 'restricted';
  responders: string[];
  replyToMessageId: string | null;
  replyToPreview?: {
    seq: number;
    fromDisplayName: string;
    fromAvatarColor: string;
    excerpt: string;
  } | null;
  kind: 'message' | 'question' | 'answer' | 'summary' | 'system';
  text: string;
  references: string[];
  sourceDeliveryId: string | null;
  createdAt: string;
  deliveries?: DeliveryRecord[];
  reservations?: SpeakerReservation[];
}

export interface InteractionQuestion {
  id: string;
  header?: string;
  question: string;
  options?: { label: string; description?: string }[];
  multiple?: boolean;
  allowText?: boolean;
  secret?: boolean;
  optional?: boolean;
  when?: { key: string; op: 'eq' | 'neq'; value: string }[];
  inputType?: 'integer' | 'number' | 'email' | 'url' | 'date' | 'date-time';
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
}

export interface InteractionRequest {
  description?: string;
  kind: 'question' | 'approval' | 'external';
  questions: InteractionQuestion[];
  canSkip: boolean;
}

export type InteractionAnswer =
  { skip: true; answers?: never } | { skip?: false; answers: Record<string, string[]> };

export interface InteractionRecord extends InteractionRequest {
  id: string;
  roomId: string;
  messageId: string;
  deliveryId: string;
  memberId: string;
  memberName: string;
  nativeSessionId: string;
  product: ProductId;
  createdAt: string;
  seq: number;
}

export type DeliveryReason =
  | 'codex_network'
  | 'codex_auth'
  | 'codex_write'
  | 'codex_model'
  | 'passed'
  | 'owner_closed'
  | 'owner_stopped'
  | 'topic_expired'
  | 'permission_revoked'
  | 'member_left'
  | 'guard_failed'
  | 'crash_recovered'
  | 'legacy_timeout'
  | 'legacy_final_review'
  | 'daemon_unavailable'
  | 'queued'
  | 'priority_queued'
  | 'supplementing'
  | 'supplemented'
  | 'merged'
  | 'pending_tool_review'
  | 'unmatched_tool'
  | 'late_reply'
  | 'member_left_late'
  | 'stale_binding';

export interface DeliveryRecord {
  pendingForks?: string;
  blockedBy?: string;
  blockedByRoomId?: string;
  codexBranch?: boolean;
  reasonCode?: DeliveryReason | null;
  id: string;
  messageId: string;
  roomId: string;
  roundId: string;
  targetMemberId: string;
  targetDisplayName?: string;
  targetProduct?: ProductId | 'human';
  targetSessionTail?: string;
  bindingId: string;
  bindingEpoch: number;
  scheduleEpoch: number;
  state: DeliveryState;
  /** A live host read this delivery and has an outstanding reply challenge. */
  recipientRead?: boolean;
  awaitingNativeExit?: 'host' | 'worker';
  review?: 'waiting' | 'check' | 'closed' | 'adopted';
  nativeRequestId: string | null;
  nativeTurnId: string | null;
  attemptCount: number;
  candidateText: string | null;
  errorText: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalRecord {
  id: string;
  roomId: string;
  roomName?: string;
  memberId: string;
  memberDisplayName?: string;
  memberProduct?: ProductId | 'human';
  memberSessionTail?: string;
  title: string;
  toolName: string;
  relativePath: string;
  scopeSummary: string;
  riskLevel: 'low' | 'medium' | 'high';
  expiresAt: string;
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  createdAt: string;
}

export interface PairingRecord {
  code: string;
  product: ProductId;
  projectPath: string;
  fingerprint: string;
  attempts: number;
  maxAttempts: number;
  expiresAt: string;
  status: 'pending' | 'claimed' | 'confirmed' | 'expired' | 'rejected';
  claimedNativeSessionId: string | null;
  claimedTitle: string | null;
  bindingId: string | null;
  createdAt: string;
}

export interface ConnectorStatusRecord {
  checks?: { messaging: string; projects: string; questions: string; reference: string };
  product: ProductId;
  name: string;
  enabled: boolean;
  detectedStatus: 'found' | 'needs_auth' | 'not_installed' | 'incompatible' | 'mock_only';
  version: string | null;
  binaryPath: string | null;
  detail: string;
  capabilities: CapabilityDeclaration;
  boundSessionCount: number;
}

export interface RoomEventRecord {
  seq: number;
  roomId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export function buildNativeSessionKey(parts: NativeSessionKeyParts): string {
  const norm = (s: string) => s.trim().replace(/%/g, '%25').replace(/\|/g, '%7C');
  return [
    norm(parts.product),
    norm(parts.storeLocator || 'local'),
    norm(parts.accountScope || 'default'),
    norm(parts.storeNamespace || 'default'),
    parts.nativeSessionId.trim(),
  ].join('|');
}

export function extractSessionTail(nativeSessionId: string): string {
  const cleaned = nativeSessionId.replace(/[^a-zA-Z0-9]/g, '');
  if (cleaned.length <= 4) return cleaned || nativeSessionId.slice(-4);
  return cleaned.slice(-4).toLowerCase();
}

export interface SoftwareUpdate {
  current: string;
  latest?: string;
  notes?: string;
  published?: string;
  size?: number;
  relation?: 'newer' | 'same' | 'older';
  desktop: boolean;
  phase: 'idle' | 'checking' | 'queued' | 'downloading' | 'applying' | 'failed';
  error?: string;
}

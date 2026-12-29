import type {
  BindingRecord,
  CapabilityDeclaration,
  ConnectorStatusRecord,
  DeliveryState,
  InteractionRequest,
  InteractionAnswer,
  ProductId,
} from '@agent-chat/shared';

export interface DiscoveredSession {
  openProjectId?: string;
  antigravityProject?: import('./antigravity-projects.ts').AntigravityProject;
  codexProject?: import('./codex-projects.ts').CodexProjectReceipt;
  nativeSessionId: string;
  nativeTitle: string;
  model?: string;
  effort?: string;
  projectPath: string;
  surface: string;
  storeLocator?: string;
  accountScope?: string;
  storeNamespace?: string;
  onlineState: BindingRecord['onlineState'];
  capabilities: CapabilityDeclaration;
}

export interface Supplement {
  id: string;
  text: string;
  settle: (result: 'merged' | 'defer' | 'unknown') => void;
}
export interface SubmitDeliveryInput {
  canAskOwner?: boolean;
  canAskOwnerNow?: () => boolean;
  recordCodexFork?: (threadId: string) => void;
  adoptCodexBranch?: (threadId: string, title: string) => boolean;
  interaction?: (request: InteractionRequest, signal: AbortSignal) => Promise<InteractionAnswer | undefined>;
  externalInteraction?: (waiting: 'approval' | 'question' | null) => void;
  steer?: boolean;
  takeSupplement?: () => Supplement | undefined;
  antigravityProject?: import('./antigravity-projects.ts').AntigravityProject;
  codexProject?: import('./codex-projects.ts').CodexProjectReceipt;
  customBinaryPath?: string | null;
  deliveryId: string;
  roomId: string;
  binding: BindingRecord;
  envelopeText: string;
  promptText: string;
  nativeOutput?: boolean;
  files?: { name: string; uri: string }[];
  model?: string;
  effort?: string;
  authorDisplayName: string;
  recipientDisplayName: string;
  isDemo: boolean;
  recordCodexInput?: (turnId: string, inputId: string) => boolean;
  continueCodex?: (turnId: string, requestId: string) => boolean;
  canPrepare?: () => boolean;
  canSubmit?: () => boolean;
  isRunning?: () => boolean;
  onRunning?: (turnId?: string) => void;
}

export interface SubmitDeliveryResult {
  reasonCode?: import('@agent-chat/shared').DeliveryReason;
  deferred?: boolean;
  uploads?: import('../attachments.ts').Upload[];
  state: DeliveryState;
  nativeRequestId?: string | null;
  nativeTurnId?: string | null;
  immediateReplyText?: string | null;
  errorText?: string | null;
}

export interface ReconcileResult {
  mergedInto?: string;
  nativeTurnId?: string | null;
  uploads?: import('../attachments.ts').Upload[];
  state: DeliveryState;
  replyText?: string | null;
  errorText?: string | null;
}

export interface AgentAdapter {
  readonly product: ProductId;
  readonly displayName: string;
  probe(
    customBinaryPath?: string | null,
  ): Promise<Omit<ConnectorStatusRecord, 'enabled' | 'boundSessionCount'>>;
  discover(projectPath?: string): Promise<DiscoveredSession[]>;
  verify(
    binding: BindingRecord,
  ): Promise<{ ok: boolean; onlineState: BindingRecord['onlineState']; reason?: string }>;
  submit(input: SubmitDeliveryInput): Promise<SubmitDeliveryResult>;
  reconcile(
    binding: BindingRecord,
    deliveryId: string,
    nativeRequestId: string | null,
    nativeOutput?: boolean,
    customBinaryPath?: string | null,
    supplements?: string[],
    store?: import('../store.ts').RoomStore,
  ): Promise<ReconcileResult>;
  cancel(
    binding: BindingRecord,
    deliveryId: string,
    nativeRequestId: string | null,
  ): Promise<{ cancelled: boolean; detail: string }>;
}

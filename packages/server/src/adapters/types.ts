import type {
  BindingRecord,
  CapabilityDeclaration,
  ConnectorStatusRecord,
  DeliveryState,
  ProductId,
} from '@agent-chat/shared';

export interface DiscoveredSession {
  openProjectId?:string;
  antigravityProject?: import('./antigravity-projects.ts').AntigravityProject;
  codexProject?: import('./codex-projects.ts').CodexProjectReceipt;
  nativeSessionId: string;
  nativeTitle: string;
  model?:string;
  effort?:string;
  projectPath: string;
  surface: string;
  storeLocator?: string;
  accountScope?: string;
  storeNamespace?: string;
  onlineState: BindingRecord['onlineState'];
  capabilities: CapabilityDeclaration;
}

export interface SubmitDeliveryInput {
  antigravityProject?: import('./antigravity-projects.ts').AntigravityProject;
  codexProject?: import('./codex-projects.ts').CodexProjectReceipt;
  customBinaryPath?: string | null;
  deliveryId: string;
  roomId: string;
  binding: BindingRecord;
  envelopeText: string;
  promptText: string;
  outputDir?:string;
  allowExports?:boolean;
  files?:{name:string;uri:string}[];
  model?:string;
  effort?:string;
  authorDisplayName: string;
  recipientDisplayName: string;
  isDemo: boolean;
  canSubmit?: () => boolean;
  requestPermission?: (tool:string,detail:string,kind?:string)=>Promise<boolean>;
  onRunning?: (turnId?:string) => void;
}

export interface SubmitDeliveryResult {
  uploads?:import('../attachments.ts').Upload[];
  state: DeliveryState;
  nativeRequestId?: string | null;
  nativeTurnId?: string | null;
  immediateReplyText?: string | null;
  errorText?: string | null;
}

export interface ReconcileResult {
  nativeTurnId?: string | null;
  uploads?:import('../attachments.ts').Upload[];
  state: DeliveryState;
  replyText?: string | null;
  errorText?: string | null;
}

export interface AgentAdapter {
  readonly product: ProductId;
  readonly displayName: string;
  probe(customBinaryPath?: string | null): Promise<Omit<ConnectorStatusRecord, 'enabled' | 'boundSessionCount'>>;
  discover(projectPath?: string): Promise<DiscoveredSession[]>;
  verify(binding: BindingRecord): Promise<{ ok: boolean; onlineState: BindingRecord['onlineState']; reason?: string }>;
  submit(input: SubmitDeliveryInput): Promise<SubmitDeliveryResult>;
  reconcile(binding: BindingRecord, deliveryId: string, nativeRequestId: string | null,nativeOutput?:boolean): Promise<ReconcileResult>;
  cancel(binding: BindingRecord, deliveryId: string, nativeRequestId: string | null): Promise<{ cancelled: boolean; detail: string }>;
}

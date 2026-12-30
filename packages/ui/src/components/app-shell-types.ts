import type {
  ClientState,
  CreateChannelInput,
  CreateChannelPairingInput,
  FetchAttachmentBlobResult,
  InstallListingResult,
  ListingsPreviewResult,
  TestChannelInput,
  TestChannelResult,
  TranscribeAudioOptions,
  UpdateChannelBindingInput,
  UploadAttachmentOptions,
} from '@bots/client-core';
import type {
  ArtifactDetailDto,
  ArtifactShareDto,
  ArtifactStateDto,
  ArtifactSummaryDto,
  AttachmentDto,
  BotListingDetailDto,
  BotListingSummaryDto,
  BrowserLiveOpenParams,
  BrowserLiveOpenResult,
  ChannelPairingCodeDto,
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  ConnectorsTestResult,
  DigestSettingsUpdateParams,
  ExecutionApprovalDecision,
  JsonObject,
  McpConnectorApprovalMode,
  McpConnectorTransport,
  MemoriesUpdateParams,
  MemoryScope,
  SessionsSearchResult,
  SkillDto,
  SkillsCreateParams,
  SkillsDraftFromSessionParams,
  SkillsDraftFromSessionResult,
  VoiceTranscribeResult,
} from '@bots/protocol';
import type { DigestUiState } from './ActivityDigestView.vue';
import type { PortabilityActions } from '../composables/usePortability.js';
import type { SecretsUiControl } from '../composables/useSecretActions.js';
import type { ChatActionError, SendMessagePayload } from './ChatStage.vue';
import type { InlineConnectorSavePayload } from './ConnectorSetupCard.vue';
import type { RoutineUiFeedback } from './RoutinesDrawer.vue';

export interface AppShellProps {
  state: ClientState;
  machineError?: string | null;
  channelError?: string | null;
  testChannel?: (input: TestChannelInput) => Promise<TestChannelResult>;
  createChannel?: (input: CreateChannelInput) => Promise<boolean>;
  createPairingCode?: (
    input: CreateChannelPairingInput,
  ) => Promise<ChannelPairingCodeDto | null>;
  connectorError?: string | null;
  busyConnectorBotIds?: Readonly<Record<string, boolean>>;
  setBotConnectors?: (botId: string, connectorIds: string[]) => Promise<boolean>;
  memoryError?: string | null;
  deletingMemoryIds?: Readonly<Record<string, boolean>>;
  updateMemory?: (payload: MemoriesUpdateParams) => Promise<boolean>;
  skillError?: string | null;
  deletingSkillIds?: Readonly<Record<string, boolean>>;
  draftSkillFromSession?: (
    params: SkillsDraftFromSessionParams,
  ) => Promise<SkillsDraftFromSessionResult>;
  createSkill?: (params: SkillsCreateParams) => Promise<SkillDto>;
  routineUi?: RoutineUiFeedback;
  digestUi?: DigestUiState;
  secretsUi?: SecretsUiControl;
  portabilityUi?: PortabilityActions;
  testConnector?: (
    input:
      | { connectorId: string }
      | {
          transport?: McpConnectorTransport;
          url: string;
          headers?: Record<string, string>;
        },
  ) => Promise<ConnectorsTestResult>;
  startConnectorOAuth?: (
    input: ConnectorsOAuthStartParams,
  ) => Promise<ConnectorsOAuthStartResult>;
  revokeConnectorOAuth?: (connectorId: string) => Promise<void>;
  oauthCallbackOrigin?: string;
  saveInlineConnector?: (payload: InlineConnectorSavePayload) => Promise<boolean>;
  saveConnectorUpdate?: (payload: {
    connectorId: string;
    name?: string;
    transport?: McpConnectorTransport;
    url?: string;
    headers?: Record<string, string>;
    approvalMode?: McpConnectorApprovalMode;
    enabled?: boolean;
  }) => Promise<boolean>;
  groupError?: string | null;
  isSavingGroup?: boolean;
  pendingApprovalIds?: Readonly<Record<string, boolean>>;
  approvalErrors?: Readonly<Record<string, string | undefined>>;
  pushBusy?: boolean;
  pushError?: string | null;
  actionErrorBySessionId?: Readonly<Record<string, ChatActionError | undefined>>;
  uploadAttachment?: (
    file: Blob,
    options?: UploadAttachmentOptions,
  ) => Promise<AttachmentDto>;
  fetchAttachmentBlob?: (
    urlOrId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<FetchAttachmentBlobResult>;
  transcribeAudio?: (
    audio: Blob,
    options?: TranscribeAudioOptions,
  ) => Promise<VoiceTranscribeResult>;
  getArtifact?: (
    artifactId: string,
    version?: number,
  ) => Promise<ArtifactDetailDto>;
  pinArtifact?: (
    artifactId: string,
    pinned: boolean,
  ) => Promise<ArtifactSummaryDto>;
  deleteArtifact?: (artifactId: string) => Promise<void>;
  getArtifactState?: (artifactId: string) => Promise<ArtifactStateDto>;
  patchArtifactState?: (input: {
    artifactId: string;
    patch: JsonObject;
    expectedVersion?: number;
  }) => Promise<ArtifactStateDto>;
  getArtifactShare?: (artifactId: string) => Promise<ArtifactShareDto | null>;
  createArtifactShare?: (
    artifactId: string,
  ) => Promise<{ share: ArtifactShareDto; url: string }>;
  revokeArtifactShare?: (
    artifactId: string,
  ) => Promise<{ revoked: true; artifactId: string }>;
  listListings?: () => Promise<BotListingSummaryDto[]>;
  getListing?: (listingId: string) => Promise<BotListingDetailDto>;
  previewListing?: (botId: string) => Promise<ListingsPreviewResult>;
  publishListing?: (botId: string) => Promise<BotListingDetailDto>;
  unpublishListing?: (listingId: string) => Promise<void>;
  installListing?: (listingId: string) => Promise<InstallListingResult>;
  openBrowserLive?: (
    params: BrowserLiveOpenParams,
  ) => Promise<BrowserLiveOpenResult>;
  resolveBrowserLiveWsUrl?: (wsPath: string, ticket: string) => string;
  searchSessions?: (query: string) => Promise<SessionsSearchResult>;
}

export interface AppShellEmits {
  selectSession: [sessionId: string];
  archiveSession: [sessionId: string, archived: boolean];
  sendMessage: [sessionId: string, payload: SendMessagePayload];
  stopRun: [sessionId: string];
  interruptAndSend: [sessionId: string];
  resolveApproval: [payload: { sessionId: string; runId: string; approvalId: string; decision: ExecutionApprovalDecision }];
  retryActionError: [sessionId: string];
  dismissActionError: [sessionId: string];
  createGroup: [payload: { name: string; description: string; memberBotIds: string[]; onSuccess?: () => void }];
  updateGroup: [payload: { groupId: string; name: string; description: string; memberBotIds: string[]; onSuccess?: () => void }];
  deleteGroup: [payload: { groupId: string; onSuccess?: () => void }];
  clearGroupError: [];
  toggleMachineRemoteUse: [machineId: string, enabled: boolean];
  removeMachine: [machineId: string];
  toggleChannel: [channelId: string, enabled: boolean];
  deleteChannel: [channelId: string];
  updateBinding: [input: UpdateChannelBindingInput];
  unbindChannel: [bindingId: string];
  createConnector: [payload: { name: string; slug?: string; transport?: McpConnectorTransport; url: string; headers?: Record<string, string>; approvalMode: McpConnectorApprovalMode; mountBotId?: string }];
  updateConnector: [payload: { connectorId: string; name?: string; transport?: McpConnectorTransport; url?: string; headers?: Record<string, string>; approvalMode?: McpConnectorApprovalMode; enabled?: boolean; onSuccess?: () => void }];
  deleteConnector: [connectorId: string];
  clearPendingConnectorSetup: [];
  refreshRoutines: [];
  refreshActivity: [];
  refreshDigest: [windowHours: number];
  updateDigestSettings: [params: DigestSettingsUpdateParams];
  sendDigestNow: [windowHours: number];
  togglePush: [enabled: boolean];
  toggleRoutineWriteGuard: [enabled: boolean];
  toggleRoutine: [routineId: string, enabled: boolean];
  runRoutineNow: [routineId: string];
  rotateRoutineWebhook: [routineId: string];
  dismissRotatedWebhook: [];
  deleteRoutine: [routineId: string];
  refreshMemories: [payload: { scope: MemoryScope; botId?: string }];
  deleteMemory: [payload: { scope: MemoryScope; memoryId: string; botId?: string }];
  refreshSkills: [];
  deleteSkill: [skillId: string];
  logout: [];
}

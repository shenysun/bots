import type {
  BotDto,
  DesktopHostDto,
  DesktopPlatform,
  GroupDto,
  McpConnectorApprovalMode,
  McpConnectorAuthType,
  McpConnectorDto,
  McpConnectorOAuthStatus,
  McpConnectorTransport,
  UserDto,
} from '@bots/protocol';
import type {
  BotUpdatePatch,
  CreateDerivedBotInput,
  CreateDerivedBotResult,
} from './bot-defaults.js';
import type {
  AttachmentRecord,
  AttachmentScopeType,
  AttachmentStatus,
  AttachmentStore,
  BindAttachmentsInput,
  CreateAttachmentInput,
} from './attachment-types.js';
import type {
  ArtifactStore,
  CreateArtifactInput,
  CreateOrReplaceShareInput,
  CreateOrReplaceShareResult,
  GetArtifactResult,
  GetShareResult,
  ListArtifactsOptions,
  PatchArtifactStateInput,
  PatchArtifactStateResult,
  ResolvedArtifactShare,
  RevokeShareResult,
  UpdateArtifactInput,
} from './artifact-types.js';
import type { ChatRunStore } from './chat-runs-store.js';
import type { ChannelStore } from './channel-types.js';
import type {
  ClaimDueDigestInput,
  DigestSettingsRecord,
  DigestSettingsStore,
  RecordDigestDeliveryOutcomeInput,
  UpsertDigestSettingsInput,
} from './digest-types.js';
import type {
  ClaimScheduledRoutineInput,
  ConsumeAutomaticRunQuotaInput,
  ConsumeAutomaticRunQuotaResult,
  CreateRoutineInput,
  FinishRoutineRunInput,
  RecordRoutineOutcomeInput,
  RecordRoutineRunInput,
  RotateRoutineWebhookTokenInput,
  RoutineRecord,
  RoutineStore,
  UpdateRoutinePatch,
} from './routine-types.js';
import type {
  CreateExecutionSecretInput,
  DeleteExecutionSecretResult,
  ExecutionSecretRecord,
  SecretStore,
  UpdateExecutionSecretPatch,
} from './secret-types.js';
import type {
  CreateSkillInput,
  DeleteSkillResult,
  SkillStore,
  UpdateSkillPatch,
} from './skill-types.js';
import type { InstallListingResult, ListingStore } from './listing-types.js';
import type {
  ApplyWorkspaceBundleInput,
  ApplyWorkspaceBundleResult,
  PortabilityStore,
} from './portability-types.js';

export type {
  ApplyWorkspaceBundleInput,
  ApplyWorkspaceBundleResult,
  ArtifactStore,
  AttachmentRecord,
  AttachmentScopeType,
  AttachmentStatus,
  AttachmentStore,
  BindAttachmentsInput,
  BotUpdatePatch,
  ChannelStore,
  ClaimDueDigestInput,
  ClaimScheduledRoutineInput,
  ConsumeAutomaticRunQuotaInput,
  ConsumeAutomaticRunQuotaResult,
  CreateArtifactInput,
  CreateAttachmentInput,
  CreateDerivedBotInput,
  CreateDerivedBotResult,
  CreateExecutionSecretInput,
  CreateOrReplaceShareInput,
  CreateOrReplaceShareResult,
  CreateRoutineInput,
  CreateSkillInput,
  DeleteExecutionSecretResult,
  DeleteSkillResult,
  DigestSettingsRecord,
  DigestSettingsStore,
  ExecutionSecretRecord,
  FinishRoutineRunInput,
  GetArtifactResult,
  GetShareResult,
  InstallListingResult,
  ListArtifactsOptions,
  ListingStore,
  PatchArtifactStateInput,
  PatchArtifactStateResult,
  PortabilityStore,
  RecordDigestDeliveryOutcomeInput,
  RecordRoutineOutcomeInput,
  RecordRoutineRunInput,
  ResolvedArtifactShare,
  RevokeShareResult,
  RotateRoutineWebhookTokenInput,
  RoutineRecord,
  RoutineStore,
  SecretStore,
  SkillStore,
  UpdateArtifactInput,
  UpdateExecutionSecretPatch,
  UpdateRoutinePatch,
  UpdateSkillPatch,
  UpsertDigestSettingsInput,
};
export {
  DIGEST_ERROR_MAX_LENGTH,
  toDigestSettingsDto,
  truncateDigestError,
} from './digest-types.js';
export {
  ArtifactContentTooLargeError,
  assertArtifactContentWithinLimit,
} from './artifact-types.js';
export { toAttachmentDto } from './attachment-types.js';
export {
  ActiveRoutineLimitExceededError,
  AUTO_PAUSE_FAILURE_THRESHOLD,
  AUTO_RUN_QUOTA_WINDOW_MS,
  MAX_ACTIVE_ROUTINES_PER_USER,
  MAX_AUTO_RUNS_PER_HOUR_PER_USER,
  toRoutineDto,
} from './routine-types.js';
export {
  DuplicateSecretNameError,
  SecretNotFoundError,
} from './secret-types.js';
export {
  DuplicateSkillSlugError,
  SkillLimitExceededError,
  SkillValidationError,
} from './skill-types.js';
export {
  ListingForbiddenError,
  ListingLimitExceededError,
  ListingNotFoundError,
  ListingSecretBlockedError,
  ListingSourceBotNotFoundError,
} from './listing-types.js';
export {
  PortabilityArchivedBotError,
  PortabilityImportBlockedError,
  PortabilitySecretBlockedError,
  PortabilitySourceBotNotFoundError,
} from './portability-types.js';

export interface UserRecord extends UserDto {
  passwordHash: string;
  routineWriteGuardEnabled: boolean;
}

export interface BotRecord extends BotDto {
  sdkSessionId: string | null;
}

export interface TranscriptEntryInsert {
  entryType: string;
  entryKey: string | null;
  entryJson: string;
}

export interface TranscriptSearchTarget {
  readonly sessionId: string;
  readonly subpath: string;
}

export interface FindCandidateTranscriptSessionsInput {
  readonly targets: ReadonlyArray<TranscriptSearchTarget>;
  readonly query: string;
  readonly limit: number;
}

export interface FindCandidateTranscriptSessionsResult {
  readonly sessions: Array<{ sessionId: string; subpath: string }>;
  readonly truncated: boolean;
}

export interface AuthSessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

export type CloudSandboxStatus =
  | 'ready'
  | 'sleeping'
  | 'recreating'
  | 'unavailable';

export interface CloudSandboxRecord {
  userId: string;
  sandboxId: string;
  workspaceRoot: string;
  status: CloudSandboxStatus;
  lastActiveAt: Date;
  statusUpdatedAt: Date;
  createdAt: Date;
}

export interface UpsertCloudSandboxInput {
  userId: string;
  sandboxId: string;
  workspaceRoot: string;
  status: CloudSandboxStatus;
}

export type DesktopHostRecord = Omit<DesktopHostDto, 'online'> & {
  userId: string;
};

export interface UpsertDesktopHostInput {
  userId: string;
  machineId: string;
  label: string;
  platform: DesktopPlatform;
  arch: string;
  appVersion: string;
}

export interface CreateUserWithDefaultBotInput {
  email: string;
  passwordHash: string;
  displayName: string;
}

export interface CreateUserWithDefaultBotResult {
  user: UserRecord;
  defaultBot: BotDto;
}

export class EmailAlreadyExistsError extends Error {
  constructor(email: string) {
    super(`Email already registered: ${email}`);
    this.name = 'EmailAlreadyExistsError';
  }
}

export class DefaultBotProtectedError extends Error {
  constructor(message = 'Default main Bot cannot be deleted') {
    super(message);
    this.name = 'DefaultBotProtectedError';
  }
}

export class InvalidGroupMembersError extends Error {
  constructor(message = 'Group must contain at least one valid Bot member') {
    super(message);
    this.name = 'InvalidGroupMembersError';
  }
}

export class DuplicateConnectorSlugError extends Error {
  constructor(slug: string) {
    super(`Connector slug already exists: ${slug}`);
    this.name = 'DuplicateConnectorSlugError';
  }
}

export class ConnectorNotFoundError extends Error {
  readonly missingConnectorIds: readonly string[];

  constructor(missingConnectorIds: readonly string[]) {
    super(`Connector(s) not found: ${missingConnectorIds.join(', ')}`);
    this.name = 'ConnectorNotFoundError';
    this.missingConnectorIds = [...missingConnectorIds];
  }
}

export interface McpConnectorRecord extends McpConnectorDto {
  encryptedHeaders: string;
  encryptedOAuthState: string;
}

export interface DeleteConnectorResult {
  deleted: boolean;
  affectedBotIds: string[];
}

export interface CreateMcpConnectorInput {
  userId: string;
  name: string;
  slug: string;
  transport: McpConnectorTransport;
  url: string;
  authType?: McpConnectorAuthType;
  oauthStatus?: McpConnectorOAuthStatus;
  oauthExpiresAt?: string | null;
  encryptedOAuthState?: string;
  encryptedHeaders: string;
  headerKeys: string[];
  approvalMode: McpConnectorApprovalMode;
  enabled: boolean;
}

export interface UpdateMcpConnectorPatch {
  name?: string;
  transport?: McpConnectorTransport;
  url?: string;
  authType?: McpConnectorAuthType;
  oauthStatus?: McpConnectorOAuthStatus;
  oauthExpiresAt?: string | null;
  encryptedOAuthState?: string;
  encryptedHeaders?: string;
  headerKeys?: string[];
  approvalMode?: McpConnectorApprovalMode;
  enabled?: boolean;
}

export interface CreateGroupInput {
  userId: string;
  name: string;
  description?: string;
  memberBotIds: readonly string[];
}

export interface GroupUpdatePatch {
  name?: string;
  description?: string;
  memberBotIds?: readonly string[];
}

export interface RemoveBotFromGroupsResult {
  updatedGroups: GroupDto[];
  deletedGroupIds: string[];
}

export interface BotsRepository
  extends ChatRunStore,
    AttachmentStore,
    ArtifactStore,
    SkillStore,
    SecretStore,
    RoutineStore,
    ListingStore,
    PortabilityStore {
  readonly channels: ChannelStore;
  readonly digest: DigestSettingsStore;
  createUserWithDefaultBot(
    input: CreateUserWithDefaultBotInput,
  ): Promise<CreateUserWithDefaultBotResult>;

  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(userId: string): Promise<UserRecord | null>;
  getRoutineWriteGuardEnabled(userId: string): Promise<boolean | null>;
  setRoutineWriteGuardEnabled(
    userId: string,
    enabled: boolean,
  ): Promise<boolean | null>;

  createSession(input: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<AuthSessionRecord>;

  findActiveSessionByTokenHash(tokenHash: string): Promise<AuthSessionRecord | null>;
  revokeSession(sessionId: string): Promise<void>;

  listBotsByUserId(userId: string): Promise<BotDto[]>;
  listBotRecordsByUserId(userId: string): Promise<BotRecord[]>;
  findBotByIdForUser(botId: string, userId: string): Promise<BotDto | null>;
  findBotRecordByIdForUser(
    botId: string,
    userId: string,
  ): Promise<BotRecord | null>;
  updateBotSdkSessionId(
    botId: string,
    userId: string,
    sdkSessionId: string,
  ): Promise<BotRecord | null>;
  createDerivedBot(
    input: CreateDerivedBotInput,
  ): Promise<CreateDerivedBotResult>;
  updateBot(
    botId: string,
    userId: string,
    patch: BotUpdatePatch,
  ): Promise<BotDto | null>;
  resetBotToDefaults(botId: string, userId: string): Promise<BotDto | null>;
  setBotArchived(
    botId: string,
    userId: string,
    archived: boolean,
  ): Promise<BotDto | null>;
  deleteBot(botId: string, userId: string): Promise<boolean>;

  listGroupsByUserId(userId: string): Promise<GroupDto[]>;
  findGroupByIdForUser(
    groupId: string,
    userId: string,
  ): Promise<GroupDto | null>;
  createGroup(input: CreateGroupInput): Promise<GroupDto>;
  updateGroup(
    groupId: string,
    userId: string,
    patch: GroupUpdatePatch,
  ): Promise<GroupDto | null>;
  setGroupArchived(
    groupId: string,
    userId: string,
    archived: boolean,
  ): Promise<GroupDto | null>;
  deleteGroup(groupId: string, userId: string): Promise<boolean>;
  removeBotFromGroups(
    botId: string,
    userId: string,
  ): Promise<RemoveBotFromGroupsResult>;

  appendTranscriptEntries(input: {
    projectKey: string;
    sessionId: string;
    subpath: string;
    entries: TranscriptEntryInsert[];
  }): Promise<void>;
  loadTranscriptEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<string[] | null>;
  listTranscriptSubkeys(sessionId: string): Promise<string[]>;
  listTranscriptSessions(
    projectKey: string,
  ): Promise<Array<{ sessionId: string; mtime: number }>>;
  findCandidateTranscriptSessions(
    input: FindCandidateTranscriptSessionsInput,
  ): Promise<FindCandidateTranscriptSessionsResult>;
  deleteTranscriptEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<void>;

  findCloudSandboxByUserId(userId: string): Promise<CloudSandboxRecord | null>;
  upsertCloudSandbox(
    input: UpsertCloudSandboxInput,
  ): Promise<CloudSandboxRecord>;
  updateCloudSandboxStatus(
    userId: string,
    status: CloudSandboxStatus,
  ): Promise<CloudSandboxRecord | null>;
  touchCloudSandboxActivity(userId: string): Promise<void>;
  deleteCloudSandboxByUserId(userId: string): Promise<void>;

  listDesktopHostsByUserId(userId: string): Promise<DesktopHostRecord[]>;
  findDesktopHost(
    userId: string,
    machineId: string,
  ): Promise<DesktopHostRecord | null>;
  upsertDesktopHost(input: UpsertDesktopHostInput): Promise<DesktopHostRecord>;
  updateDesktopHostRemoteUse(
    userId: string,
    machineId: string,
    enabled: boolean,
  ): Promise<DesktopHostRecord | null>;
  touchDesktopHostLastSeen(
    userId: string,
    machineId: string,
    seenAt?: Date,
  ): Promise<void>;
  deleteDesktopHost(userId: string, machineId: string): Promise<boolean>;

  listConnectorsByUserId(userId: string): Promise<McpConnectorDto[]>;
  listConnectorRecordsByIds(
    userId: string,
    connectorIds: readonly string[],
  ): Promise<McpConnectorRecord[]>;
  findConnectorByIdForUser(
    connectorId: string,
    userId: string,
  ): Promise<McpConnectorDto | null>;
  createConnector(input: CreateMcpConnectorInput): Promise<McpConnectorDto>;
  updateConnector(
    connectorId: string,
    userId: string,
    patch: UpdateMcpConnectorPatch,
  ): Promise<McpConnectorDto | null>;
  deleteConnector(
    connectorId: string,
    userId: string,
  ): Promise<DeleteConnectorResult>;
  setBotConnectors(
    botId: string,
    userId: string,
    connectorIds: readonly string[],
  ): Promise<BotDto | null>;
  attachConnectorToBot(
    botId: string,
    userId: string,
    connectorId: string,
  ): Promise<BotDto | null>;
  listBotIdsByConnectorId(
    userId: string,
    connectorId: string,
  ): Promise<string[]>;

  close(): Promise<void>;
}

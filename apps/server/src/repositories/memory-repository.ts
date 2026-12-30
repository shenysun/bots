import { randomUUID } from 'node:crypto';
import type {
  ActivityItem,
  ActivityItemStatus,
  ArtifactDetailDto,
  ArtifactStateDto,
  ArtifactSummaryDto,
  BotDto,
  BotListingDetailDto,
  BotListingSnapshot,
  BotListingSummaryDto,
  ExecutionSecretDto,
  GroupDto,
  McpConnectorDto,
  PortabilityScope,
  RoutineTargetType,
  SkillDto,
} from '@bots/protocol';
import type { PortabilityWorkspaceSnapshot } from '../portability/types.js';
import {
  InMemoryChatRunStore,
  type ChatRunRecord,
  type ClaimChatRunInput,
  type ClaimChatRunResult,
  type FailStaleChatRunsInput,
  type FinishChatRunInput,
} from './chat-runs-store.js';
import { InMemoryGroupsStore } from './groups-store.js';
import { InMemoryArtifactStore } from './memory-artifacts.js';
import { InMemoryAttachmentStore } from './memory-attachments.js';
import { InMemoryBotsStore } from './memory-bots.js';
import { InMemoryChannelStore } from './memory-channels.js';
import { InMemoryConnectorStore } from './memory-connectors.js';
import { InMemoryDesktopHostStore } from './memory-desktop-hosts.js';
import { InMemoryDigestSettingsStore } from './memory-digest.js';
import { InMemoryListingStore } from './memory-listings.js';
import { InMemoryPortabilityStore } from './memory-portability.js';
import { InMemoryRoutineStore } from './memory-routines.js';
import { InMemorySandboxStore } from './memory-sandboxes.js';
import { InMemorySecretStore } from './memory-secrets.js';
import { InMemorySkillStore } from './memory-skills.js';
import { InMemoryTranscriptStore } from './memory-transcript.js';
import {
  EmailAlreadyExistsError,
  type ApplyWorkspaceBundleInput,
  type ApplyWorkspaceBundleResult,
  type AttachmentRecord,
  type AttachmentScopeType,
  type AuthSessionRecord,
  type BindAttachmentsInput,
  type BotRecord,
  type BotsRepository,
  type BotUpdatePatch,
  type ClaimScheduledRoutineInput,
  type CloudSandboxRecord,
  type CloudSandboxStatus,
  type ConsumeAutomaticRunQuotaInput,
  type ConsumeAutomaticRunQuotaResult,
  type CreateArtifactInput,
  type CreateAttachmentInput,
  type CreateDerivedBotInput,
  type CreateDerivedBotResult,
  type CreateExecutionSecretInput,
  type CreateGroupInput,
  type CreateMcpConnectorInput,
  type CreateOrReplaceShareInput,
  type CreateOrReplaceShareResult,
  type CreateRoutineInput,
  type CreateSkillInput,
  type CreateUserWithDefaultBotInput,
  type CreateUserWithDefaultBotResult,
  type DeleteConnectorResult,
  type DeleteExecutionSecretResult,
  type DeleteSkillResult,
  type DesktopHostRecord,
  type ExecutionSecretRecord,
  type FindCandidateTranscriptSessionsInput,
  type FindCandidateTranscriptSessionsResult,
  type FinishRoutineRunInput,
  type GetArtifactResult,
  type GetShareResult,
  type GroupUpdatePatch,
  type InstallListingResult,
  type ListArtifactsOptions,
  type PatchArtifactStateInput,
  type PatchArtifactStateResult,
  type McpConnectorRecord,
  type RecordRoutineOutcomeInput,
  type RecordRoutineRunInput,
  type RemoveBotFromGroupsResult,
  type ResolvedArtifactShare,
  type RevokeShareResult,
  type RotateRoutineWebhookTokenInput,
  type RoutineRecord,
  type TranscriptEntryInsert,
  type UpdateArtifactInput,
  type UpdateExecutionSecretPatch,
  type UpdateMcpConnectorPatch,
  type UpdateRoutinePatch,
  type UpdateSkillPatch,
  type UpsertCloudSandboxInput,
  type UpsertDesktopHostInput,
  type UserRecord,
} from './types.js';

export class InMemoryBotsRepository implements BotsRepository {
  private readonly usersById = new Map<string, UserRecord>();
  private readonly userIdByEmail = new Map<string, string>();
  private readonly sessionsById = new Map<string, AuthSessionRecord>();
  private readonly sandboxes = new InMemorySandboxStore();
  private readonly desktopHosts = new InMemoryDesktopHostStore();
  private readonly connectors: InMemoryConnectorStore;
  private readonly skills: InMemorySkillStore;
  private readonly secrets: InMemorySecretStore;
  private readonly bots: InMemoryBotsStore;
  private readonly attachments = new InMemoryAttachmentStore();
  private readonly artifacts = new InMemoryArtifactStore();
  private readonly routines = new InMemoryRoutineStore();
  readonly channels: InMemoryChannelStore;
  readonly digest = new InMemoryDigestSettingsStore();
  private readonly listings: InMemoryListingStore;
  private readonly portability: InMemoryPortabilityStore;
  private readonly transcript = new InMemoryTranscriptStore();
  private readonly sessionIdByTokenHash = new Map<string, string>();
  private readonly groups: InMemoryGroupsStore;
  private readonly chatRuns: InMemoryChatRunStore;

  constructor() {
    this.bots = new InMemoryBotsStore({
      getConnectorIds: (botId) => this.connectors.getBotConnectorIds(botId),
      getSkillIds: (botId) => this.skills.getBotSkillIds(botId),
      getSecretIds: (botId) => this.secrets.getBotSecretIds(botId),
    });
    const isActiveBot = (botId: string, userId: string): boolean =>
      this.bots.hasActiveBot(botId, userId);
    this.connectors = new InMemoryConnectorStore(isActiveBot);
    this.skills = new InMemorySkillStore(isActiveBot);
    this.secrets = new InMemorySecretStore(isActiveBot);
    this.groups = new InMemoryGroupsStore(isActiveBot);
    this.channels = new InMemoryChannelStore(
      (targetType, targetId, userId) =>
        targetType === 'bot'
          ? isActiveBot(targetId, userId)
          : this.groups.hasActiveGroup(targetId, userId),
      async (userId, bindingIds, now) => {
        await this.digest.clearBindingReferences(userId, bindingIds, now);
      },
    );
    this.chatRuns = new InMemoryChatRunStore(async (sessionId, userId) => {
      if (isActiveBot(sessionId, userId)) {
        return true;
      }
      return this.groups.hasActiveGroup(sessionId, userId);
    });
    this.listings = new InMemoryListingStore({
      getAuthorDisplayName: (userId) => this.usersById.get(userId)?.displayName ?? null,
      findBotForUser: (botId, userId) => this.bots.findByIdForUser(botId, userId),
      listSkillsByIds: (userId, ids) => this.skills.listByIds(userId, ids),
      listAllSkillsByUserId: (userId) => this.skills.listByUserId(userId),
      listConnectorsByIds: (userId, ids) =>
        this.connectors.listRecordsByIds(userId, ids),
      createDerivedBotSync: (input) => this.createDerivedBotSync(input),
      createSkillSync: (input) => this.skills.create(input),
      hydrateBotDto: (botId, userId) => this.bots.findByIdForUser(botId, userId),
    });
    this.portability = new InMemoryPortabilityStore({
      listBotsByUserId: (userId) => this.bots.listByUserId(userId),
      findBotForUser: (botId, userId) => this.bots.findByIdForUser(botId, userId),
      createDerivedBotSync: (input) => this.createDerivedBotSync(input),
      updateBotSync: (botId, userId, patch) => this.bots.update(botId, userId, patch),
      listSkillsByUserId: (userId) => this.skills.listByUserId(userId),
      listSkillsByIds: (userId, ids) => this.skills.listByIds(userId, ids),
      createSkillSync: (input) => this.skills.create(input),
      updateSkillSync: (skillId, userId, patch) =>
        this.skills.update(skillId, userId, patch),
      setBotSkillIdsSync: (botId, userId, skillIds) =>
        this.skills.setBotSkillIds(botId, userId, skillIds),
      listGroupsByUserId: (userId) => this.groups.listByUserId(userId),
      createGroupSync: (input) => this.groups.create(input),
      updateGroupSync: (groupId, userId, patch) =>
        this.groups.update(groupId, userId, patch),
      listRoutinesByUserIdSync: (userId) =>
        this.routines.listRoutinesByUserIdSync(userId),
      createRoutineSync: (input) => this.routines.createRoutineSync(input),
      updateRoutineSync: (routineId, userId, patch) =>
        this.routines.updateRoutineSync(routineId, userId, patch),
      listConnectorsByUserId: (userId) => this.connectors.listByUserId(userId),
      listSecretsByUserId: (userId) => this.secrets.listByUserId(userId),
      listSecretsByIds: (userId, ids) => this.secrets.listByIds(userId, ids),
    });
  }

  async createUserWithDefaultBot(
    input: CreateUserWithDefaultBotInput,
  ): Promise<CreateUserWithDefaultBotResult> {
    const normalizedEmail = input.email.trim().toLowerCase();
    if (this.userIdByEmail.has(normalizedEmail)) {
      throw new EmailAlreadyExistsError(normalizedEmail);
    }

    const nowIso = new Date().toISOString();
    const userId = randomUUID();

    const user: UserRecord = {
      id: userId,
      email: normalizedEmail,
      passwordHash: input.passwordHash,
      displayName: input.displayName,
      routineWriteGuardEnabled: true,
      createdAt: nowIso,
    };

    this.usersById.set(userId, user);
    this.userIdByEmail.set(normalizedEmail, userId);
    const defaultBot = this.bots.seedDefaultBot(userId, nowIso);

    return {
      user: { ...user },
      defaultBot,
    };
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const userId = this.userIdByEmail.get(email.trim().toLowerCase());
    if (!userId) return null;
    const user = this.usersById.get(userId);
    return user ? { ...user } : null;
  }

  async findUserById(userId: string): Promise<UserRecord | null> {
    const user = this.usersById.get(userId);
    return user ? { ...user } : null;
  }

  async getRoutineWriteGuardEnabled(userId: string): Promise<boolean | null> {
    const user = this.usersById.get(userId);
    return user ? user.routineWriteGuardEnabled : null;
  }

  async setRoutineWriteGuardEnabled(
    userId: string,
    enabled: boolean,
  ): Promise<boolean | null> {
    const user = this.usersById.get(userId);
    if (!user) return null;
    this.usersById.set(userId, { ...user, routineWriteGuardEnabled: enabled });
    return enabled;
  }

  async createSession(input: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<AuthSessionRecord> {
    const session: AuthSessionRecord = {
      id: randomUUID(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdAt: new Date(),
    };
    this.sessionsById.set(session.id, session);
    this.sessionIdByTokenHash.set(session.tokenHash, session.id);
    return { ...session };
  }

  async findActiveSessionByTokenHash(
    tokenHash: string,
  ): Promise<AuthSessionRecord | null> {
    const sessionId = this.sessionIdByTokenHash.get(tokenHash);
    if (!sessionId) return null;
    const session = this.sessionsById.get(sessionId);
    if (!session) return null;
    if (session.revokedAt !== null) return null;
    if (session.expiresAt.getTime() <= Date.now()) return null;
    return { ...session };
  }

  async revokeSession(sessionId: string): Promise<void> {
    const session = this.sessionsById.get(sessionId);
    if (!session) return;
    this.sessionsById.set(sessionId, {
      ...session,
      revokedAt: new Date(),
    });
  }

  private createDerivedBotSync(input: CreateDerivedBotInput): BotDto {
    const validConnectorIds =
      input.connectorIds !== undefined
        ? this.connectors.validateOwnedConnectorIds(input.userId, input.connectorIds)
        : undefined;
    const bot = this.bots.createDerivedSync(input);
    if (validConnectorIds !== undefined) {
      this.connectors.setBotConnectorIds(bot.id, input.userId, validConnectorIds);
      return this.bots.findByIdForUser(bot.id, input.userId) ?? bot;
    }
    return bot;
  }

  async listBotsByUserId(userId: string): Promise<BotDto[]> { return this.bots.listByUserId(userId); }
  async listBotRecordsByUserId(userId: string): Promise<BotRecord[]> { return this.bots.listRecordsByUserId(userId); }
  async findBotByIdForUser(botId: string, userId: string): Promise<BotDto | null> { return this.bots.findByIdForUser(botId, userId); }
  async findBotRecordByIdForUser(botId: string, userId: string): Promise<BotRecord | null> { return this.bots.findRecordByIdForUser(botId, userId); }
  async updateBotSdkSessionId(botId: string, userId: string, sdkSessionId: string): Promise<BotRecord | null> { return this.bots.updateSdkSessionId(botId, userId, sdkSessionId); }
  async createDerivedBot(input: CreateDerivedBotInput): Promise<CreateDerivedBotResult> { return { bot: this.createDerivedBotSync(input) }; }
  async updateBot(botId: string, userId: string, patch: BotUpdatePatch): Promise<BotDto | null> {
    if (!this.bots.hasActiveBot(botId, userId)) return null;
    const validConnectorIds =
      patch.connectorIds !== undefined
        ? this.connectors.validateOwnedConnectorIds(userId, patch.connectorIds)
        : undefined;
    const updated = this.bots.update(botId, userId, patch);
    if (!updated) return null;
    if (validConnectorIds !== undefined) {
      this.connectors.setBotConnectorIds(botId, userId, validConnectorIds);
      return this.bots.findByIdForUser(botId, userId);
    }
    return updated;
  }
  async resetBotToDefaults(botId: string, userId: string): Promise<BotDto | null> {
    if (!this.bots.hasActiveBot(botId, userId)) return null;
    this.connectors.clearBotConnectors(botId);
    this.skills.clearBotSkills(botId);
    this.secrets.clearBotSecrets(botId);
    return this.bots.resetToDefaults(botId, userId);
  }
  async setBotArchived(botId: string, userId: string, archived: boolean): Promise<BotDto | null> { return this.bots.setArchived(botId, userId, archived); }
  async deleteBot(botId: string, userId: string): Promise<boolean> {
    const now = new Date();
    const deleted = this.bots.softDelete(botId, userId, now);
    if (!deleted) return false;
    this.connectors.clearBotConnectors(botId);
    this.skills.clearBotSkills(botId);
    this.secrets.clearBotSecrets(botId);
    await this.routines.cascadeDeleteRoutinesByTarget('bot', botId, userId, now);
    await this.channels.cascadeDeleteBindingsByTarget('bot', botId, userId);
    return true;
  }

  async listGroupsByUserId(userId: string): Promise<GroupDto[]> { return this.groups.listByUserId(userId); }
  async findGroupByIdForUser(groupId: string, userId: string): Promise<GroupDto | null> { return this.groups.findByIdForUser(groupId, userId); }
  async createGroup(input: CreateGroupInput): Promise<GroupDto> { return this.groups.create(input); }
  async updateGroup(groupId: string, userId: string, patch: GroupUpdatePatch): Promise<GroupDto | null> { return this.groups.update(groupId, userId, patch); }
  async setGroupArchived(groupId: string, userId: string, archived: boolean): Promise<GroupDto | null> { return this.groups.setArchived(groupId, userId, archived); }
  async deleteGroup(groupId: string, userId: string): Promise<boolean> {
    const deleted = this.groups.delete(groupId, userId);
    if (deleted) {
      await this.routines.cascadeDeleteRoutinesByTarget('group', groupId, userId);
      await this.channels.cascadeDeleteBindingsByTarget('group', groupId, userId);
    }
    return deleted;
  }
  async removeBotFromGroups(botId: string, userId: string): Promise<RemoveBotFromGroupsResult> {
    const result = this.groups.removeBotFromGroups(botId, userId);
    for (const groupId of result.deletedGroupIds) {
      await this.routines.cascadeDeleteRoutinesByTarget('group', groupId, userId);
      await this.channels.cascadeDeleteBindingsByTarget('group', groupId, userId);
    }
    return result;
  }

  async appendTranscriptEntries(input: { projectKey: string; sessionId: string; subpath: string; entries: TranscriptEntryInsert[] }): Promise<void> { this.transcript.appendEntries(input); }
  async loadTranscriptEntries(input: { sessionId: string; subpath: string }): Promise<string[] | null> { return this.transcript.loadEntries(input); }
  async listTranscriptSubkeys(sessionId: string): Promise<string[]> { return this.transcript.listSubkeys(sessionId); }
  async listTranscriptSessions(projectKey: string): Promise<Array<{ sessionId: string; mtime: number }>> { return this.transcript.listSessions(projectKey); }
  async findCandidateTranscriptSessions(input: FindCandidateTranscriptSessionsInput): Promise<FindCandidateTranscriptSessionsResult> { return this.transcript.findCandidateSessions(input); }
  async deleteTranscriptEntries(input: { sessionId: string; subpath: string }): Promise<void> { this.transcript.deleteEntries(input); }

  async findCloudSandboxByUserId(userId: string): Promise<CloudSandboxRecord | null> { return this.sandboxes.findByUserId(userId); }
  async upsertCloudSandbox(input: UpsertCloudSandboxInput): Promise<CloudSandboxRecord> { return this.sandboxes.upsert(input); }
  async updateCloudSandboxStatus(userId: string, status: CloudSandboxStatus): Promise<CloudSandboxRecord | null> { return this.sandboxes.updateStatus(userId, status); }
  async touchCloudSandboxActivity(userId: string): Promise<void> { this.sandboxes.touchActivity(userId); }
  async deleteCloudSandboxByUserId(userId: string): Promise<void> { this.sandboxes.deleteByUserId(userId); }

  async listDesktopHostsByUserId(userId: string): Promise<DesktopHostRecord[]> { return this.desktopHosts.listByUserId(userId); }
  async findDesktopHost(userId: string, machineId: string): Promise<DesktopHostRecord | null> { return this.desktopHosts.find(userId, machineId); }
  async upsertDesktopHost(input: UpsertDesktopHostInput): Promise<DesktopHostRecord> { return this.desktopHosts.upsert(input); }
  async updateDesktopHostRemoteUse(userId: string, machineId: string, enabled: boolean): Promise<DesktopHostRecord | null> { return this.desktopHosts.updateRemoteUse(userId, machineId, enabled); }
  async touchDesktopHostLastSeen(userId: string, machineId: string, seenAt?: Date): Promise<void> { this.desktopHosts.touchLastSeen(userId, machineId, seenAt); }
  async deleteDesktopHost(userId: string, machineId: string): Promise<boolean> {
    const deleted = this.desktopHosts.delete(userId, machineId);
    if (deleted) {
      this.channels.clearPreferredMachine(userId, machineId);
    }
    return deleted;
  }

  async listConnectorsByUserId(userId: string): Promise<McpConnectorDto[]> { return this.connectors.listByUserId(userId); }
  async listConnectorRecordsByIds(userId: string, connectorIds: readonly string[]): Promise<McpConnectorRecord[]> { return this.connectors.listRecordsByIds(userId, connectorIds); }
  async findConnectorByIdForUser(connectorId: string, userId: string): Promise<McpConnectorDto | null> { return this.connectors.findByIdForUser(connectorId, userId); }
  async createConnector(input: CreateMcpConnectorInput): Promise<McpConnectorDto> { return this.connectors.create(input); }
  async updateConnector(connectorId: string, userId: string, patch: UpdateMcpConnectorPatch): Promise<McpConnectorDto | null> { return this.connectors.update(connectorId, userId, patch); }
  async deleteConnector(connectorId: string, userId: string): Promise<DeleteConnectorResult> { return this.connectors.delete(connectorId, userId); }
  async setBotConnectors(botId: string, userId: string, connectorIds: readonly string[]): Promise<BotDto | null> {
    if (!this.bots.hasActiveBot(botId, userId)) return null;
    this.connectors.setBotConnectorIds(botId, userId, connectorIds);
    return this.bots.findByIdForUser(botId, userId);
  }
  async attachConnectorToBot(botId: string, userId: string, connectorId: string): Promise<BotDto | null> {
    if (!this.bots.hasActiveBot(botId, userId)) return null;
    this.connectors.attachConnectorToBot(botId, userId, connectorId);
    return this.bots.findByIdForUser(botId, userId);
  }
  async listBotIdsByConnectorId(userId: string, connectorId: string): Promise<string[]> { return this.connectors.listBotIdsByConnectorId(userId, connectorId); }

  async listSkillsByUserId(userId: string): Promise<SkillDto[]> { return this.skills.listByUserId(userId); }
  async listSkillsByIds(userId: string, skillIds: readonly string[]): Promise<SkillDto[]> { return this.skills.listByIds(userId, skillIds); }
  async findSkillByIdForUser(skillId: string, userId: string): Promise<SkillDto | null> { return this.skills.findByIdForUser(skillId, userId); }
  async findSkillBySlugForUser(slug: string, userId: string): Promise<SkillDto | null> { return this.skills.findBySlugForUser(slug, userId); }
  async createSkill(input: CreateSkillInput): Promise<SkillDto> { return this.skills.create(input); }
  async updateSkill(skillId: string, userId: string, patch: UpdateSkillPatch): Promise<SkillDto | null> { return this.skills.update(skillId, userId, patch); }
  async deleteSkill(skillId: string, userId: string): Promise<DeleteSkillResult> { return this.skills.delete(skillId, userId); }
  async setBotSkills(botId: string, userId: string, skillIds: readonly string[]): Promise<BotDto | null> {
    if (!this.bots.hasActiveBot(botId, userId)) return null;
    this.skills.setBotSkillIds(botId, userId, skillIds);
    return this.bots.findByIdForUser(botId, userId);
  }

  async listSecretsByUserId(userId: string): Promise<ExecutionSecretDto[]> { return this.secrets.listByUserId(userId); }
  async listSecretsByIds(userId: string, secretIds: readonly string[]): Promise<ExecutionSecretDto[]> { return this.secrets.listByIds(userId, secretIds); }
  async listSecretRecordsByIds(userId: string, secretIds: readonly string[]): Promise<ExecutionSecretRecord[]> { return this.secrets.listRecordsByIds(userId, secretIds); }
  async findSecretByIdForUser(secretId: string, userId: string): Promise<ExecutionSecretDto | null> { return this.secrets.findByIdForUser(secretId, userId); }
  async createSecret(input: CreateExecutionSecretInput): Promise<ExecutionSecretDto> { return this.secrets.create(input); }
  async updateSecret(secretId: string, userId: string, patch: UpdateExecutionSecretPatch): Promise<ExecutionSecretDto | null> { return this.secrets.update(secretId, userId, patch); }
  async deleteSecret(secretId: string, userId: string): Promise<DeleteExecutionSecretResult> { return this.secrets.delete(secretId, userId); }
  async setBotSecrets(botId: string, userId: string, secretIds: readonly string[]): Promise<BotDto | null> {
    if (!this.bots.hasActiveBot(botId, userId)) return null;
    this.secrets.setBotSecretIds(botId, userId, secretIds);
    return this.bots.findByIdForUser(botId, userId);
  }
  async listBotIdsBySecretId(userId: string, secretId: string): Promise<string[]> { return this.secrets.listBotIdsBySecretId(userId, secretId); }

  async close(): Promise<void> {}

  claimChatRun(input: ClaimChatRunInput): Promise<ClaimChatRunResult> { return this.chatRuns.claimChatRun(input); }
  findChatRunById(runId: string): Promise<ChatRunRecord | null> { return this.chatRuns.findChatRunById(runId); }
  findChatRunByClientMessageId(sessionId: string, clientMessageId: string): Promise<ChatRunRecord | null> { return this.chatRuns.findChatRunByClientMessageId(sessionId, clientMessageId); }
  findRunningChatRunBySessionId(sessionId: string): Promise<ChatRunRecord | null> { return this.chatRuns.findRunningChatRunBySessionId(sessionId); }
  finishChatRun(runId: string, input: FinishChatRunInput): Promise<void> { return this.chatRuns.finishChatRun(runId, input); }
  touchChatRunHeartbeats(runIds: readonly string[], heartbeatAt: Date): Promise<void> { return this.chatRuns.touchChatRunHeartbeats(runIds, heartbeatAt); }
  failStaleChatRuns(input: FailStaleChatRunsInput): Promise<ChatRunRecord[]> { return this.chatRuns.failStaleChatRuns(input); }

  createAttachment(input: CreateAttachmentInput): Promise<AttachmentRecord> { return this.attachments.createAttachment(input); }
  findAttachmentById(id: string): Promise<AttachmentRecord | null> { return this.attachments.findAttachmentById(id); }
  findAttachmentsByIdsForUser(userId: string, ids: readonly string[]): Promise<AttachmentRecord[]> { return this.attachments.findAttachmentsByIdsForUser(userId, ids); }
  bindAttachmentsToMessage(input: BindAttachmentsInput): Promise<AttachmentRecord[]> { return this.attachments.bindAttachmentsToMessage(input); }
  listAttachmentsByScope(scopeType: AttachmentScopeType, scopeId: string): Promise<AttachmentRecord[]> { return this.attachments.listAttachmentsByScope(scopeType, scopeId); }
  listExpiredPendingAttachments(olderThan: Date, limit?: number): Promise<AttachmentRecord[]> { return this.attachments.listExpiredPendingAttachments(olderThan, limit); }
  deleteAttachmentsByIds(ids: readonly string[]): Promise<number> { return this.attachments.deleteAttachmentsByIds(ids); }

  createArtifact(input: CreateArtifactInput): Promise<ArtifactDetailDto> { return this.artifacts.createArtifact(input); }
  updateArtifact(input: UpdateArtifactInput): Promise<ArtifactDetailDto | null> { return this.artifacts.updateArtifact(input); }
  listArtifactsByUserId(userId: string, options?: ListArtifactsOptions): Promise<ArtifactSummaryDto[]> { return this.artifacts.listArtifactsByUserId(userId, options); }
  getArtifactForUser(userId: string, artifactId: string, version?: number): Promise<GetArtifactResult> { return this.artifacts.getArtifactForUser(userId, artifactId, version); }
  setArtifactPinned(userId: string, artifactId: string, pinned: boolean): Promise<ArtifactSummaryDto | null> { return this.artifacts.setArtifactPinned(userId, artifactId, pinned); }
  deleteArtifactForUser(userId: string, artifactId: string): Promise<boolean> { return this.artifacts.deleteArtifactForUser(userId, artifactId); }
  getArtifactState(userId: string, artifactId: string): Promise<ArtifactStateDto | null> { return this.artifacts.getArtifactState(userId, artifactId); }
  patchArtifactState(input: PatchArtifactStateInput): Promise<PatchArtifactStateResult> { return this.artifacts.patchArtifactState(input); }
  getShare(userId: string, artifactId: string): Promise<GetShareResult> { return this.artifacts.getShare(userId, artifactId); }
  createOrReplaceShare(input: CreateOrReplaceShareInput): Promise<CreateOrReplaceShareResult> { return this.artifacts.createOrReplaceShare(input); }
  revokeShare(userId: string, artifactId: string): Promise<RevokeShareResult> { return this.artifacts.revokeShare(userId, artifactId); }
  resolveShareByTokenHash(tokenHash: string): Promise<ResolvedArtifactShare | null> { return this.artifacts.resolveShareByTokenHash(tokenHash); }

  listRoutinesByUserId(userId: string): Promise<RoutineRecord[]> { return this.routines.listRoutinesByUserId(userId); }
  findRoutineById(routineId: string): Promise<RoutineRecord | null> { return this.routines.findRoutineById(routineId); }
  findRoutineByIdForUser(routineId: string, userId: string): Promise<RoutineRecord | null> { return this.routines.findRoutineByIdForUser(routineId, userId); }
  countActiveRoutinesByUserId(userId: string): Promise<number> { return this.routines.countActiveRoutinesByUserId(userId); }
  createRoutine(input: CreateRoutineInput): Promise<RoutineRecord> { return this.routines.createRoutine(input); }
  updateRoutine(routineId: string, userId: string, patch: UpdateRoutinePatch): Promise<RoutineRecord | null> { return this.routines.updateRoutine(routineId, userId, patch); }
  rotateRoutineWebhookToken(routineId: string, userId: string, input: RotateRoutineWebhookTokenInput): Promise<RoutineRecord | null> { return this.routines.rotateRoutineWebhookToken(routineId, userId, input); }
  deleteRoutine(routineId: string, userId: string, now?: Date): Promise<boolean> { return this.routines.deleteRoutine(routineId, userId, now); }
  cascadeDeleteRoutinesByTarget(targetType: RoutineTargetType, targetId: string, userId: string, now?: Date): Promise<number> { return this.routines.cascadeDeleteRoutinesByTarget(targetType, targetId, userId, now); }
  listDueScheduledRoutines(now: Date, limit?: number): Promise<RoutineRecord[]> { return this.routines.listDueScheduledRoutines(now, limit); }
  claimScheduledRoutine(input: ClaimScheduledRoutineInput): Promise<RoutineRecord | null> { return this.routines.claimScheduledRoutine(input); }
  recordRoutineRunOutcome(routineId: string, input: RecordRoutineOutcomeInput): Promise<RoutineRecord | null> { return this.routines.recordRoutineRunOutcome(routineId, input); }
  tryConsumeAutomaticRunQuota(input: ConsumeAutomaticRunQuotaInput): Promise<ConsumeAutomaticRunQuotaResult> { return this.routines.tryConsumeAutomaticRunQuota(input); }
  recordRoutineRun(input: RecordRoutineRunInput): Promise<ActivityItem> { return this.routines.recordRoutineRun(input); }
  finishRoutineRun(routineRunId: string, input: FinishRoutineRunInput): Promise<ActivityItem | null> { return this.routines.finishRoutineRun(routineRunId, input); }
  listRecentRoutineRunsByUser(userId: string, limit?: number, status?: ActivityItemStatus): Promise<ActivityItem[]> { return this.routines.listRecentRoutineRunsByUser(userId, limit, status); }
  listRoutineRunsByUserInWindow(userId: string, start: Date, end: Date, limit?: number): Promise<ActivityItem[]> { return this.routines.listRoutineRunsByUserInWindow(userId, start, end, limit); }

  async listListings(): Promise<BotListingSummaryDto[]> { return this.listings.listListings(); }
  async getListingById(listingId: string): Promise<BotListingDetailDto | null> { return this.listings.getListingById(listingId); }
  async previewListing(botId: string, authorUserId: string): Promise<BotListingSnapshot> { return this.listings.previewListing(botId, authorUserId); }
  async publishListing(botId: string, authorUserId: string): Promise<BotListingDetailDto> { return this.listings.publishListing(botId, authorUserId); }
  async unpublishListing(listingId: string, userId: string): Promise<void> { this.listings.unpublishListing(listingId, userId); }
  async installListing(listingId: string, installerUserId: string): Promise<InstallListingResult> { return this.listings.installListing(listingId, installerUserId); }

  async getPortabilitySnapshot(userId: string, scope: PortabilityScope, botId?: string): Promise<PortabilityWorkspaceSnapshot> {
    return this.portability.getPortabilitySnapshot(userId, scope, botId);
  }
  async applyWorkspaceBundle(userId: string, input: ApplyWorkspaceBundleInput): Promise<ApplyWorkspaceBundleResult> {
    return this.portability.applyWorkspaceBundle(userId, input);
  }
}

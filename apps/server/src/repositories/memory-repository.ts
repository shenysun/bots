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
  GroupDto,
  McpConnectorDto,
  RoutineTargetType,
  SkillDto,
} from '@bots/protocol';
import {
  buildResetBotValues,
  DEFAULT_BOT_CAPABILITIES,
  DEFAULT_PRIME_BOT_CONFIG,
} from './bot-defaults.js';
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
import { InMemoryChannelStore } from './memory-channels.js';
import { InMemoryConnectorStore } from './memory-connectors.js';
import { InMemoryDesktopHostStore } from './memory-desktop-hosts.js';
import { InMemoryDigestSettingsStore } from './memory-digest.js';
import { InMemoryListingStore } from './memory-listings.js';
import { InMemoryRoutineStore } from './memory-routines.js';
import { InMemorySandboxStore } from './memory-sandboxes.js';
import { InMemorySkillStore } from './memory-skills.js';
import { InMemoryTranscriptStore } from './memory-transcript.js';
import {
  DefaultBotProtectedError,
  EmailAlreadyExistsError,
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
  type CreateGroupInput,
  type CreateMcpConnectorInput,
  type CreateOrReplaceShareInput,
  type CreateOrReplaceShareResult,
  type CreateRoutineInput,
  type CreateSkillInput,
  type CreateUserWithDefaultBotInput,
  type CreateUserWithDefaultBotResult,
  type DeleteConnectorResult,
  type DeleteSkillResult,
  type DesktopHostRecord,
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
  type UpdateMcpConnectorPatch,
  type UpdateRoutinePatch,
  type UpdateSkillPatch,
  type UpsertCloudSandboxInput,
  type UpsertDesktopHostInput,
  type UserRecord,
} from './types.js';

interface StoredBot extends BotRecord {
  deletedAt: Date | null;
}

function toBotDto(stored: StoredBot): BotDto {
  const { deletedAt: _del, sdkSessionId: _sdk, ...dto } = stored;
  return dto;
}

function toBotRecord(stored: StoredBot): BotRecord {
  const { deletedAt: _del, ...record } = stored;
  return record;
}

export class InMemoryBotsRepository implements BotsRepository {
  private readonly usersById = new Map<string, UserRecord>();
  private readonly userIdByEmail = new Map<string, string>();
  private readonly sessionsById = new Map<string, AuthSessionRecord>();
  private readonly sandboxes = new InMemorySandboxStore();
  private readonly desktopHosts = new InMemoryDesktopHostStore();
  private readonly connectors: InMemoryConnectorStore;
  private readonly skills: InMemorySkillStore;
  private readonly attachments = new InMemoryAttachmentStore();
  private readonly artifacts = new InMemoryArtifactStore();
  private readonly routines = new InMemoryRoutineStore();
  readonly channels: InMemoryChannelStore;
  readonly digest = new InMemoryDigestSettingsStore();
  private readonly listings: InMemoryListingStore;
  private readonly transcript = new InMemoryTranscriptStore();
  private readonly sessionIdByTokenHash = new Map<string, string>();
  private readonly botsById = new Map<string, StoredBot>();
  private readonly groups: InMemoryGroupsStore;
  private readonly chatRuns: InMemoryChatRunStore;

  constructor() {
    const isActiveBot = (botId: string, userId: string): boolean => {
      const bot = this.botsById.get(botId);
      return bot !== undefined && bot.userId === userId && bot.deletedAt === null;
    };
    this.connectors = new InMemoryConnectorStore(isActiveBot);
    this.skills = new InMemorySkillStore(isActiveBot);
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
      findBotForUser: (botId, userId) => {
        const bot = this.botsById.get(botId);
        return bot && bot.userId === userId && bot.deletedAt === null
          ? this.hydrateBotDto(bot)
          : null;
      },
      listSkillsByIds: (userId, ids) => this.skills.listByIds(userId, ids),
      listAllSkillsByUserId: (userId) => this.skills.listByUserId(userId),
      listConnectorsByIds: (userId, ids) =>
        this.connectors.listRecordsByIds(userId, ids),
      createDerivedBotSync: (input) => this.createDerivedBotSync(input),
      createSkillSync: (input) => this.skills.create(input),
      hydrateBotDto: (botId, userId) => {
        const bot = this.botsById.get(botId);
        return bot && bot.userId === userId && bot.deletedAt === null
          ? this.hydrateBotDto(bot)
          : null;
      },
    });
  }

  private hydrateBotDto(stored: StoredBot): BotDto {
    return {
      ...toBotDto(stored),
      connectorIds: this.connectors.getBotConnectorIds(stored.id),
      skillIds: this.skills.getBotSkillIds(stored.id),
    };
  }

  private hydrateBotRecord(stored: StoredBot): BotRecord {
    return {
      ...toBotRecord(stored),
      connectorIds: this.connectors.getBotConnectorIds(stored.id),
      skillIds: this.skills.getBotSkillIds(stored.id),
    };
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
    const botId = randomUUID();

    const user: UserRecord = {
      id: userId,
      email: normalizedEmail,
      passwordHash: input.passwordHash,
      displayName: input.displayName,
      routineWriteGuardEnabled: true,
      createdAt: nowIso,
    };

    const defaultBot: StoredBot = {
      id: botId,
      userId,
      ...DEFAULT_PRIME_BOT_CONFIG,
      skillIds: [],
      isDefault: true,
      sdkSessionId: null,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.usersById.set(userId, user);
    this.userIdByEmail.set(normalizedEmail, userId);
    this.botsById.set(botId, defaultBot);

    return {
      user: { ...user },
      defaultBot: this.hydrateBotDto(defaultBot),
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

  async listBotsByUserId(userId: string): Promise<BotDto[]> {
    const result: BotDto[] = [];
    for (const bot of this.botsById.values()) {
      if (bot.userId === userId && bot.deletedAt === null) {
        result.push(this.hydrateBotDto(bot));
      }
    }
    return result.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.createdAt.localeCompare(b.createdAt);
    });
  }

  private getActiveBot(botId: string, userId: string): StoredBot | null {
    const bot = this.botsById.get(botId);
    return bot && bot.userId === userId && bot.deletedAt === null ? bot : null;
  }

  async findBotByIdForUser(botId: string, userId: string): Promise<BotDto | null> {
    const bot = this.getActiveBot(botId, userId);
    return bot ? this.hydrateBotDto(bot) : null;
  }

  async findBotRecordByIdForUser(botId: string, userId: string): Promise<BotRecord | null> {
    const bot = this.getActiveBot(botId, userId);
    return bot ? this.hydrateBotRecord(bot) : null;
  }

  async updateBotSdkSessionId(botId: string, userId: string, sdkSessionId: string): Promise<BotRecord | null> {
    const bot = this.getActiveBot(botId, userId);
    if (!bot) return null;
    const updated: StoredBot = { ...bot, sdkSessionId, updatedAt: new Date().toISOString() };
    this.botsById.set(botId, updated);
    return this.hydrateBotRecord(updated);
  }

  private createDerivedBotSync(input: CreateDerivedBotInput): BotDto {
    const validConnectorIds =
      input.connectorIds !== undefined
        ? this.connectors.validateOwnedConnectorIds(input.userId, input.connectorIds)
        : undefined;
    const nowIso = new Date().toISOString();
    const botId = randomUUID();

    const storedBot: StoredBot = {
      id: botId,
      userId: input.userId,
      name: input.name,
      description: input.description ?? '',
      avatar: input.avatar ?? 'bot',
      systemPrompt: input.systemPrompt,
      memoryNotes: input.memoryNotes ?? DEFAULT_BOT_CAPABILITIES.memoryNotes,
      executionEnabled:
        input.executionEnabled ?? DEFAULT_BOT_CAPABILITIES.executionEnabled,
      webSearchEnabled:
        input.webSearchEnabled ?? DEFAULT_BOT_CAPABILITIES.webSearchEnabled,
      targetPreference:
        input.targetPreference ?? DEFAULT_BOT_CAPABILITIES.targetPreference,
      preferredMachineId: input.preferredMachineId ?? null,
      modelTier: input.modelTier ?? null,
      skillIds: [],
      isDefault: false,
      sdkSessionId: null,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.botsById.set(botId, storedBot);
    if (validConnectorIds !== undefined) {
      this.connectors.setBotConnectorIds(botId, input.userId, validConnectorIds);
    }
    return this.hydrateBotDto(storedBot);
  }

  async createDerivedBot(
    input: CreateDerivedBotInput,
  ): Promise<CreateDerivedBotResult> {
    return { bot: this.createDerivedBotSync(input) };
  }

  async updateBot(
    botId: string,
    userId: string,
    patch: BotUpdatePatch,
  ): Promise<BotDto | null> {
    const existing = this.botsById.get(botId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }
    const validConnectorIds =
      patch.connectorIds !== undefined
        ? this.connectors.validateOwnedConnectorIds(userId, patch.connectorIds)
        : undefined;
    const updated: StoredBot = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
      ...(patch.systemPrompt !== undefined ? { systemPrompt: patch.systemPrompt } : {}),
      ...(patch.memoryNotes !== undefined ? { memoryNotes: patch.memoryNotes } : {}),
      ...(patch.executionEnabled !== undefined ? { executionEnabled: patch.executionEnabled } : {}),
      ...(patch.webSearchEnabled !== undefined ? { webSearchEnabled: patch.webSearchEnabled } : {}),
      ...(patch.targetPreference !== undefined ? { targetPreference: patch.targetPreference } : {}),
      ...(patch.preferredMachineId !== undefined ? { preferredMachineId: patch.preferredMachineId } : {}),
      ...(patch.modelTier !== undefined ? { modelTier: patch.modelTier } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.botsById.set(botId, updated);
    if (validConnectorIds !== undefined) {
      this.connectors.setBotConnectorIds(botId, userId, validConnectorIds);
    }
    return this.hydrateBotDto(updated);
  }

  async resetBotToDefaults(
    botId: string,
    userId: string,
  ): Promise<BotDto | null> {
    const existing = this.botsById.get(botId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }
    const defaults = buildResetBotValues(existing.isDefault);
    const updated: StoredBot = {
      ...existing,
      ...defaults,
      updatedAt: new Date().toISOString(),
    };
    this.botsById.set(botId, updated);
    this.connectors.clearBotConnectors(botId);
    this.skills.clearBotSkills(botId);
    return this.hydrateBotDto(updated);
  }

  async deleteBot(botId: string, userId: string): Promise<boolean> {
    const bot = this.botsById.get(botId);
    if (!bot || bot.userId !== userId || bot.deletedAt !== null) {
      return false;
    }
    if (bot.isDefault) {
      throw new DefaultBotProtectedError();
    }
    const now = new Date();
    this.botsById.set(botId, { ...bot, deletedAt: now, updatedAt: now.toISOString() });
    this.connectors.clearBotConnectors(botId);
    this.skills.clearBotSkills(botId);
    await this.routines.cascadeDeleteRoutinesByTarget('bot', botId, userId, now);
    await this.channels.cascadeDeleteBindingsByTarget('bot', botId, userId);
    return true;
  }

  async listGroupsByUserId(userId: string): Promise<GroupDto[]> { return this.groups.listByUserId(userId); }
  async findGroupByIdForUser(groupId: string, userId: string): Promise<GroupDto | null> { return this.groups.findByIdForUser(groupId, userId); }
  async createGroup(input: CreateGroupInput): Promise<GroupDto> { return this.groups.create(input); }
  async updateGroup(groupId: string, userId: string, patch: GroupUpdatePatch): Promise<GroupDto | null> { return this.groups.update(groupId, userId, patch); }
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
  async deleteDesktopHost(userId: string, machineId: string): Promise<boolean> { return this.desktopHosts.delete(userId, machineId); }

  async listConnectorsByUserId(userId: string): Promise<McpConnectorDto[]> { return this.connectors.listByUserId(userId); }
  async listConnectorRecordsByIds(userId: string, connectorIds: readonly string[]): Promise<McpConnectorRecord[]> { return this.connectors.listRecordsByIds(userId, connectorIds); }
  async findConnectorByIdForUser(connectorId: string, userId: string): Promise<McpConnectorDto | null> { return this.connectors.findByIdForUser(connectorId, userId); }
  async createConnector(input: CreateMcpConnectorInput): Promise<McpConnectorDto> { return this.connectors.create(input); }
  async updateConnector(connectorId: string, userId: string, patch: UpdateMcpConnectorPatch): Promise<McpConnectorDto | null> { return this.connectors.update(connectorId, userId, patch); }
  async deleteConnector(connectorId: string, userId: string): Promise<DeleteConnectorResult> { return this.connectors.delete(connectorId, userId); }
  async setBotConnectors(botId: string, userId: string, connectorIds: readonly string[]): Promise<BotDto | null> {
    const bot = this.getActiveBot(botId, userId);
    if (!bot) return null;
    this.connectors.setBotConnectorIds(botId, userId, connectorIds);
    return this.hydrateBotDto(bot);
  }
  async attachConnectorToBot(botId: string, userId: string, connectorId: string): Promise<BotDto | null> {
    const bot = this.getActiveBot(botId, userId);
    if (!bot) return null;
    this.connectors.attachConnectorToBot(botId, userId, connectorId);
    return this.hydrateBotDto(bot);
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
    const bot = this.botsById.get(botId);
    if (!bot || bot.userId !== userId || bot.deletedAt !== null) return null;
    this.skills.setBotSkillIds(botId, userId, skillIds);
    return this.hydrateBotDto(bot);
  }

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
}

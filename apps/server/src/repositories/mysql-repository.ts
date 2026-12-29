import { randomUUID } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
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
import { botsAuthSessions, botsBots, botsUsers } from '../db/schema.js';
import type { PortabilityWorkspaceSnapshot } from '../portability/types.js';
import { DEFAULT_PRIME_BOT_CONFIG } from './bot-defaults.js';
import {
  MySqlChatRunStore,
  type ChatRunRecord,
  type ClaimChatRunInput,
  type ClaimChatRunResult,
  type FailStaleChatRunsInput,
  type FinishChatRunInput,
} from './chat-runs-store.js';
import { MySqlGroupsStore } from './groups-store.js';
import { toBotDto, toUserRecord } from './mappers.js';
import { MysqlArtifactStore } from './mysql-artifacts.js';
import { MysqlAttachmentStore } from './mysql-attachments.js';
import { MySqlBotHelpers } from './mysql-bots.js';
import { MysqlChannelStore } from './mysql-channels.js';
import { MysqlConnectorStore } from './mysql-connectors.js';
import { MysqlDigestSettingsStore } from './mysql-digest.js';
import { MySqlDesktopHostHelpers } from './mysql-desktop-hosts.js';
import { MysqlListingStore } from './mysql-listings.js';
import { MysqlPortabilityStore } from './mysql-portability.js';
import { MysqlRoutineStore } from './mysql-routines.js';
import { MySqlSandboxHelpers } from './mysql-sandboxes.js';
import { MysqlSecretStore } from './mysql-secrets.js';
import { MysqlSkillStore } from './mysql-skills.js';
import { MySqlTranscriptHelpers } from './mysql-transcript.js';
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

export class MySqlBotsRepository implements BotsRepository {
  private readonly pool: mysql.Pool;
  private readonly db: MySql2Database;
  private readonly bots: MySqlBotHelpers;
  private readonly transcript: MySqlTranscriptHelpers;
  private readonly sandboxes: MySqlSandboxHelpers;
  private readonly desktopHosts: MySqlDesktopHostHelpers;
  private readonly connectors: MysqlConnectorStore;
  private readonly skills: MysqlSkillStore;
  private readonly secrets: MysqlSecretStore;
  private readonly attachments: MysqlAttachmentStore;
  private readonly artifacts: MysqlArtifactStore;
  private readonly routines: MysqlRoutineStore;
  readonly channels: MysqlChannelStore;
  readonly digest: MysqlDigestSettingsStore;
  private readonly listings: MysqlListingStore;
  private readonly portability: MysqlPortabilityStore;
  private readonly groups: MySqlGroupsStore;
  private readonly chatRuns: MySqlChatRunStore;

  constructor(mysqlUrl: string) {
    this.pool = mysql.createPool(mysqlUrl);
    this.db = drizzle(this.pool);
    this.transcript = new MySqlTranscriptHelpers(this.db);
    this.sandboxes = new MySqlSandboxHelpers(this.db);
    this.desktopHosts = new MySqlDesktopHostHelpers(this.db);
    this.connectors = new MysqlConnectorStore(this.db);
    this.skills = new MysqlSkillStore(this.db);
    this.secrets = new MysqlSecretStore(this.db);
    this.bots = new MySqlBotHelpers(this.db, this.connectors, this.skills, this.secrets);
    this.attachments = new MysqlAttachmentStore(this.db);
    this.artifacts = new MysqlArtifactStore(this.db);
    this.routines = new MysqlRoutineStore(this.db);
    this.channels = new MysqlChannelStore(this.db);
    this.digest = new MysqlDigestSettingsStore(this.db);
    this.listings = new MysqlListingStore(this.db);
    this.portability = new MysqlPortabilityStore(this.db);
    this.groups = new MySqlGroupsStore(this.db);
    this.chatRuns = new MySqlChatRunStore(this.db);
  }

  getDb(): MySql2Database {
    return this.db;
  }

  async createUserWithDefaultBot(
    input: CreateUserWithDefaultBotInput,
  ): Promise<CreateUserWithDefaultBotResult> {
    const normalizedEmail = input.email.trim().toLowerCase();
    const now = new Date();
    const userId = randomUUID();
    const botId = randomUUID();

    try {
      return await this.db.transaction(async (tx) => {
        const existing = await tx
          .select({ id: botsUsers.id })
          .from(botsUsers)
          .where(eq(botsUsers.email, normalizedEmail))
          .limit(1);

        if (existing.length > 0) {
          throw new EmailAlreadyExistsError(normalizedEmail);
        }

        await tx.insert(botsUsers).values({
          id: userId,
          email: normalizedEmail,
          passwordHash: input.passwordHash,
          displayName: input.displayName,
          routineWriteGuardEnabled: true,
          createdAt: now,
          updatedAt: now,
        });

        const {
          maxSteps: _defaultMaxSteps,
          maxSpendUsd: _defaultMaxSpendUsd,
          ...primeBotColumns
        } = DEFAULT_PRIME_BOT_CONFIG;
        const defaultBotRow = {
          id: botId,
          userId,
          ...primeBotColumns,
          maxStepsPerRun: null,
          maxSpendCents: null,
          isDefault: true,
          sdkSessionId: null,
          archivedAt: null,
          deletedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        await tx.insert(botsBots).values(defaultBotRow);

        return {
          user: {
            id: userId,
            email: normalizedEmail,
            passwordHash: input.passwordHash,
            displayName: input.displayName,
            routineWriteGuardEnabled: true,
            createdAt: now.toISOString(),
          },
          defaultBot: toBotDto(defaultBotRow),
        };
      });
    } catch (err) {
      if (
        err instanceof EmailAlreadyExistsError ||
        (typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          err.code === 'ER_DUP_ENTRY')
      ) {
        throw new EmailAlreadyExistsError(normalizedEmail);
      }
      throw err;
    }
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const normalizedEmail = email.trim().toLowerCase();
    const rows = await this.db
      .select()
      .from(botsUsers)
      .where(eq(botsUsers.email, normalizedEmail))
      .limit(1);
    return rows[0] ? toUserRecord(rows[0]) : null;
  }

  async findUserById(userId: string): Promise<UserRecord | null> {
    const rows = await this.db
      .select()
      .from(botsUsers)
      .where(eq(botsUsers.id, userId))
      .limit(1);
    return rows[0] ? toUserRecord(rows[0]) : null;
  }

  async getRoutineWriteGuardEnabled(userId: string): Promise<boolean | null> {
    const rows = await this.db
      .select({
        routineWriteGuardEnabled: botsUsers.routineWriteGuardEnabled,
      })
      .from(botsUsers)
      .where(eq(botsUsers.id, userId))
      .limit(1);
    return rows[0] ? rows[0].routineWriteGuardEnabled : null;
  }

  async setRoutineWriteGuardEnabled(
    userId: string,
    enabled: boolean,
  ): Promise<boolean | null> {
    return this.db.transaction(async (tx) => {
      const existing = await tx
        .select({ id: botsUsers.id })
        .from(botsUsers)
        .where(eq(botsUsers.id, userId))
        .limit(1);
      if (existing.length === 0) return null;
      await tx
        .update(botsUsers)
        .set({ routineWriteGuardEnabled: enabled, updatedAt: new Date() })
        .where(eq(botsUsers.id, userId));
      return enabled;
    });
  }

  async createSession(input: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<AuthSessionRecord> {
    const id = randomUUID();
    const createdAt = new Date();
    await this.db.insert(botsAuthSessions).values({
      id,
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdAt,
    });
    return { id, userId: input.userId, tokenHash: input.tokenHash, expiresAt: input.expiresAt, revokedAt: null, createdAt };
  }

  async findActiveSessionByTokenHash(tokenHash: string): Promise<AuthSessionRecord | null> {
    const now = new Date();
    const rows = await this.db
      .select()
      .from(botsAuthSessions)
      .where(and(eq(botsAuthSessions.tokenHash, tokenHash), isNull(botsAuthSessions.revokedAt), gt(botsAuthSessions.expiresAt, now)))
      .limit(1);
    return rows[0] ?? null;
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.db.update(botsAuthSessions).set({ revokedAt: new Date() }).where(eq(botsAuthSessions.id, sessionId));
  }

  listBotsByUserId(userId: string): Promise<BotDto[]> { return this.bots.listByUserId(userId); }
  listBotRecordsByUserId(userId: string): Promise<BotRecord[]> { return this.bots.listRecordsByUserId(userId); }
  findBotByIdForUser(botId: string, userId: string): Promise<BotDto | null> { return this.bots.findByIdForUser(botId, userId); }
  findBotRecordByIdForUser(botId: string, userId: string): Promise<BotRecord | null> { return this.bots.findRecordByIdForUser(botId, userId); }
  updateBotSdkSessionId(botId: string, userId: string, sdkSessionId: string): Promise<BotRecord | null> { return this.bots.updateSdkSessionId(botId, userId, sdkSessionId); }
  createDerivedBot(input: CreateDerivedBotInput): Promise<CreateDerivedBotResult> { return this.bots.createDerived(input); }
  updateBot(botId: string, userId: string, patch: BotUpdatePatch): Promise<BotDto | null> { return this.bots.update(botId, userId, patch); }
  resetBotToDefaults(botId: string, userId: string): Promise<BotDto | null> { return this.bots.resetToDefaults(botId, userId); }
  setBotArchived(botId: string, userId: string, archived: boolean): Promise<BotDto | null> { return this.bots.setArchived(botId, userId, archived); }
  deleteBot(botId: string, userId: string): Promise<boolean> { return this.bots.delete(botId, userId); }

  listGroupsByUserId(userId: string): Promise<GroupDto[]> { return this.groups.listByUserId(userId); }
  findGroupByIdForUser(groupId: string, userId: string): Promise<GroupDto | null> { return this.groups.findByIdForUser(groupId, userId); }
  createGroup(input: CreateGroupInput): Promise<GroupDto> { return this.groups.create(input); }
  updateGroup(groupId: string, userId: string, patch: GroupUpdatePatch): Promise<GroupDto | null> { return this.groups.update(groupId, userId, patch); }
  setGroupArchived(groupId: string, userId: string, archived: boolean): Promise<GroupDto | null> { return this.groups.setArchived(groupId, userId, archived); }
  deleteGroup(groupId: string, userId: string): Promise<boolean> { return this.groups.delete(groupId, userId); }
  removeBotFromGroups(botId: string, userId: string): Promise<RemoveBotFromGroupsResult> { return this.groups.removeBotFromGroups(botId, userId); }

  appendTranscriptEntries(input: { projectKey: string; sessionId: string; subpath: string; entries: TranscriptEntryInsert[] }): Promise<void> { return this.transcript.appendEntries(input); }
  loadTranscriptEntries(input: { sessionId: string; subpath: string }): Promise<string[] | null> { return this.transcript.loadEntries(input); }
  listTranscriptSubkeys(sessionId: string): Promise<string[]> { return this.transcript.listSubkeys(sessionId); }
  listTranscriptSessions(projectKey: string): Promise<Array<{ sessionId: string; mtime: number }>> { return this.transcript.listSessions(projectKey); }
  findCandidateTranscriptSessions(input: FindCandidateTranscriptSessionsInput): Promise<FindCandidateTranscriptSessionsResult> { return this.transcript.findCandidateSessions(input); }
  deleteTranscriptEntries(input: { sessionId: string; subpath: string }): Promise<void> { return this.transcript.deleteEntries(input); }

  findCloudSandboxByUserId(userId: string): Promise<CloudSandboxRecord | null> { return this.sandboxes.findByUserId(userId); }
  upsertCloudSandbox(input: UpsertCloudSandboxInput): Promise<CloudSandboxRecord> { return this.sandboxes.upsert(input); }
  updateCloudSandboxStatus(userId: string, status: CloudSandboxStatus): Promise<CloudSandboxRecord | null> { return this.sandboxes.updateStatus(userId, status); }
  touchCloudSandboxActivity(userId: string): Promise<void> { return this.sandboxes.touchActivity(userId); }
  deleteCloudSandboxByUserId(userId: string): Promise<void> { return this.sandboxes.deleteByUserId(userId); }

  listDesktopHostsByUserId(userId: string): Promise<DesktopHostRecord[]> { return this.desktopHosts.listByUserId(userId); }
  findDesktopHost(userId: string, machineId: string): Promise<DesktopHostRecord | null> { return this.desktopHosts.find(userId, machineId); }
  upsertDesktopHost(input: UpsertDesktopHostInput): Promise<DesktopHostRecord> { return this.desktopHosts.upsert(input); }
  updateDesktopHostRemoteUse(userId: string, machineId: string, enabled: boolean): Promise<DesktopHostRecord | null> { return this.desktopHosts.updateRemoteUse(userId, machineId, enabled); }
  touchDesktopHostLastSeen(userId: string, machineId: string, seenAt?: Date): Promise<void> { return this.desktopHosts.touchLastSeen(userId, machineId, seenAt); }
  deleteDesktopHost(userId: string, machineId: string): Promise<boolean> { return this.desktopHosts.delete(userId, machineId); }

  listConnectorsByUserId(userId: string): Promise<McpConnectorDto[]> { return this.connectors.listByUserId(userId); }
  listConnectorRecordsByIds(userId: string, ids: readonly string[]): Promise<McpConnectorRecord[]> { return this.connectors.listRecordsByIds(userId, ids); }
  findConnectorByIdForUser(id: string, userId: string): Promise<McpConnectorDto | null> { return this.connectors.findByIdForUser(id, userId); }
  createConnector(input: CreateMcpConnectorInput): Promise<McpConnectorDto> { return this.connectors.create(input); }
  updateConnector(id: string, userId: string, patch: UpdateMcpConnectorPatch): Promise<McpConnectorDto | null> { return this.connectors.update(id, userId, patch); }
  deleteConnector(id: string, userId: string): Promise<DeleteConnectorResult> { return this.connectors.delete(id, userId); }
  async setBotConnectors(botId: string, userId: string, connectorIds: readonly string[]): Promise<BotDto | null> {
    const row = await this.connectors.setBotConnectors(botId, userId, connectorIds);
    return row ? this.bots.hydrateDto(row) : null;
  }
  async attachConnectorToBot(botId: string, userId: string, connectorId: string): Promise<BotDto | null> {
    const row = await this.connectors.attachToBot(botId, userId, connectorId);
    return row ? this.bots.hydrateDto(row) : null;
  }
  listBotIdsByConnectorId(userId: string, connectorId: string): Promise<string[]> { return this.connectors.listBotIdsByConnectorId(userId, connectorId); }

  listSkillsByUserId(userId: string): Promise<SkillDto[]> { return this.skills.listByUserId(userId); }
  listSkillsByIds(userId: string, ids: readonly string[]): Promise<SkillDto[]> { return this.skills.listByIds(userId, ids); }
  findSkillByIdForUser(id: string, userId: string): Promise<SkillDto | null> { return this.skills.findByIdForUser(id, userId); }
  findSkillBySlugForUser(slug: string, userId: string): Promise<SkillDto | null> { return this.skills.findBySlugForUser(slug, userId); }
  createSkill(input: CreateSkillInput): Promise<SkillDto> { return this.skills.create(input); }
  updateSkill(id: string, userId: string, patch: UpdateSkillPatch): Promise<SkillDto | null> { return this.skills.update(id, userId, patch); }
  deleteSkill(id: string, userId: string): Promise<DeleteSkillResult> { return this.skills.delete(id, userId); }
  async setBotSkills(botId: string, userId: string, skillIds: readonly string[]): Promise<BotDto | null> {
    const row = await this.skills.setBotSkills(botId, userId, skillIds);
    return row ? this.bots.hydrateDto(row) : null;
  }

  listSecretsByUserId(userId: string): Promise<ExecutionSecretDto[]> { return this.secrets.listByUserId(userId); }
  listSecretsByIds(userId: string, ids: readonly string[]): Promise<ExecutionSecretDto[]> { return this.secrets.listByIds(userId, ids); }
  listSecretRecordsByIds(userId: string, ids: readonly string[]): Promise<ExecutionSecretRecord[]> { return this.secrets.listRecordsByIds(userId, ids); }
  findSecretByIdForUser(id: string, userId: string): Promise<ExecutionSecretDto | null> { return this.secrets.findByIdForUser(id, userId); }
  createSecret(input: CreateExecutionSecretInput): Promise<ExecutionSecretDto> { return this.secrets.create(input); }
  updateSecret(id: string, userId: string, patch: UpdateExecutionSecretPatch): Promise<ExecutionSecretDto | null> { return this.secrets.update(id, userId, patch); }
  deleteSecret(id: string, userId: string): Promise<DeleteExecutionSecretResult> { return this.secrets.delete(id, userId); }
  async setBotSecrets(botId: string, userId: string, secretIds: readonly string[]): Promise<BotDto | null> {
    const row = await this.secrets.setBotSecrets(botId, userId, secretIds);
    return row ? this.bots.hydrateDto(row) : null;
  }
  listBotIdsBySecretId(userId: string, secretId: string): Promise<string[]> { return this.secrets.listBotIdsBySecretId(userId, secretId); }

  async close(): Promise<void> { await this.pool.end(); }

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

  listListings(): Promise<BotListingSummaryDto[]> { return this.listings.listListings(); }
  getListingById(listingId: string): Promise<BotListingDetailDto | null> { return this.listings.getListingById(listingId); }
  previewListing(botId: string, authorUserId: string): Promise<BotListingSnapshot> { return this.listings.previewListing(botId, authorUserId); }
  publishListing(botId: string, authorUserId: string): Promise<BotListingDetailDto> { return this.listings.publishListing(botId, authorUserId); }
  unpublishListing(listingId: string, userId: string): Promise<void> { return this.listings.unpublishListing(listingId, userId); }
  installListing(listingId: string, installerUserId: string): Promise<InstallListingResult> { return this.listings.installListing(listingId, installerUserId); }

  getPortabilitySnapshot(userId: string, scope: PortabilityScope, botId?: string): Promise<PortabilityWorkspaceSnapshot> {
    return this.portability.getPortabilitySnapshot(userId, scope, botId);
  }
  applyWorkspaceBundle(userId: string, input: ApplyWorkspaceBundleInput): Promise<ApplyWorkspaceBundleResult> {
    return this.portability.applyWorkspaceBundle(userId, input);
  }
}

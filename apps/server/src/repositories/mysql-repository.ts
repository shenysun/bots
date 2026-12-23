import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, isNull } from 'drizzle-orm';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import type {
  ArtifactDetailDto,
  ArtifactSummaryDto,
  BotDto,
  GroupDto,
  McpConnectorDto,
  RoutineTargetType,
  SkillDto,
} from '@bots/protocol';
import {
  botsAuthSessions,
  botsBotSkills,
  botsBots,
  botsUsers,
} from '../db/schema.js';
import { MySqlChatRunStore } from './chat-runs-store.js';
import type {
  ChatRunRecord,
  ClaimChatRunInput,
  ClaimChatRunResult,
  FailStaleChatRunsInput,
  FinishChatRunInput,
} from './chat-runs-store.js';
import { MySqlGroupsStore } from './groups-store.js';
import {
  buildResetBotValues,
  DEFAULT_BOT_CAPABILITIES,
  DEFAULT_PRIME_BOT_CONFIG,
} from './bot-defaults.js';
import { toBotDto, toBotRecord, toUserRecord } from './mappers.js';
import { MysqlArtifactStore } from './mysql-artifacts.js';
import { MysqlAttachmentStore } from './mysql-attachments.js';
import {
  cascadeDeleteChannelBindingsByTargetTx,
  MysqlChannelStore,
} from './mysql-channels.js';
import { MysqlConnectorStore } from './mysql-connectors.js';
import { MySqlDesktopHostHelpers } from './mysql-desktop-hosts.js';
import {
  cascadeDeleteRoutinesByTargetTx,
  MysqlRoutineStore,
} from './mysql-routines.js';
import { MySqlSandboxHelpers } from './mysql-sandboxes.js';
import { MysqlSkillStore } from './mysql-skills.js';
import { MySqlTranscriptHelpers } from './mysql-transcript.js';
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
  type CreateArtifactInput,
  type CreateAttachmentInput,
  type CreateDerivedBotInput,
  type CreateDerivedBotResult,
  type CreateGroupInput,
  type CreateMcpConnectorInput,
  type CreateRoutineInput,
  type CreateSkillInput,
  type CreateUserWithDefaultBotInput,
  type CreateUserWithDefaultBotResult,
  type DeleteSkillResult,
  type DesktopHostRecord,
  type GetArtifactResult,
  type GroupUpdatePatch,
  type ListArtifactsOptions,
  type McpConnectorRecord,
  type RecordRoutineOutcomeInput,
  type RemoveBotFromGroupsResult,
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

export class MySqlBotsRepository implements BotsRepository {
  private readonly pool: mysql.Pool;
  private readonly db: MySql2Database;
  private readonly transcript: MySqlTranscriptHelpers;
  private readonly sandboxes: MySqlSandboxHelpers;
  private readonly desktopHosts: MySqlDesktopHostHelpers;
  private readonly connectors: MysqlConnectorStore;
  private readonly skills: MysqlSkillStore;
  private readonly attachments: MysqlAttachmentStore;
  private readonly artifacts: MysqlArtifactStore;
  private readonly routines: MysqlRoutineStore;
  readonly channels: MysqlChannelStore;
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
    this.attachments = new MysqlAttachmentStore(this.db);
    this.artifacts = new MysqlArtifactStore(this.db);
    this.routines = new MysqlRoutineStore(this.db);
    this.channels = new MysqlChannelStore(this.db);
    this.groups = new MySqlGroupsStore(this.db);
    this.chatRuns = new MySqlChatRunStore(this.db);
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
          createdAt: now,
          updatedAt: now,
        });

        const defaultBotRow = {
          id: botId,
          userId,
          ...DEFAULT_PRIME_BOT_CONFIG,
          isDefault: true,
          sdkSessionId: null,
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
    return {
      id,
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdAt,
    };
  }

  async findActiveSessionByTokenHash(
    tokenHash: string,
  ): Promise<AuthSessionRecord | null> {
    const now = new Date();
    const rows = await this.db
      .select()
      .from(botsAuthSessions)
      .where(
        and(
          eq(botsAuthSessions.tokenHash, tokenHash),
          isNull(botsAuthSessions.revokedAt),
          gt(botsAuthSessions.expiresAt, now),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.db
      .update(botsAuthSessions)
      .set({ revokedAt: new Date() })
      .where(eq(botsAuthSessions.id, sessionId));
  }

  async listBotsByUserId(userId: string): Promise<BotDto[]> {
    const rows = await this.db
      .select()
      .from(botsBots)
      .where(and(eq(botsBots.userId, userId), isNull(botsBots.deletedAt)))
      .orderBy(desc(botsBots.isDefault), asc(botsBots.createdAt));
    const botIds = rows.map((r) => r.id);
    const [connectorMap, skillMap] = await Promise.all([
      this.connectors.loadBotConnectorIdsMap(botIds),
      this.skills.loadBotSkillIdsMap(botIds),
    ]);
    return rows.map((r) =>
      toBotDto(r, connectorMap.get(r.id) ?? [], skillMap.get(r.id) ?? []),
    );
  }

  private async hydrateBotDto(
    row: typeof botsBots.$inferSelect,
  ): Promise<BotDto> {
    const [connectorMap, skillMap] = await Promise.all([
      this.connectors.loadBotConnectorIdsMap([row.id]),
      this.skills.loadBotSkillIdsMap([row.id]),
    ]);
    return toBotDto(
      row,
      connectorMap.get(row.id) ?? [],
      skillMap.get(row.id) ?? [],
    );
  }

  private async hydrateBotRecord(
    row: typeof botsBots.$inferSelect,
  ): Promise<BotRecord> {
    const [connectorMap, skillMap] = await Promise.all([
      this.connectors.loadBotConnectorIdsMap([row.id]),
      this.skills.loadBotSkillIdsMap([row.id]),
    ]);
    return toBotRecord(
      row,
      connectorMap.get(row.id) ?? [],
      skillMap.get(row.id) ?? [],
    );
  }

  async findBotByIdForUser(botId: string, userId: string): Promise<BotDto | null> {
    const rows = await this.db
      .select()
      .from(botsBots)
      .where(and(eq(botsBots.id, botId), eq(botsBots.userId, userId), isNull(botsBots.deletedAt)))
      .limit(1);
    return rows[0] ? this.hydrateBotDto(rows[0]) : null;
  }

  async findBotRecordByIdForUser(botId: string, userId: string): Promise<BotRecord | null> {
    const rows = await this.db
      .select()
      .from(botsBots)
      .where(and(eq(botsBots.id, botId), eq(botsBots.userId, userId), isNull(botsBots.deletedAt)))
      .limit(1);
    return rows[0] ? this.hydrateBotRecord(rows[0]) : null;
  }

  async updateBotSdkSessionId(
    botId: string,
    userId: string,
    sdkSessionId: string,
  ): Promise<BotRecord | null> {
    const updatedRow = await this.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(botsBots)
        .where(
          and(
            eq(botsBots.id, botId),
            eq(botsBots.userId, userId),
            isNull(botsBots.deletedAt),
          ),
        )
        .limit(1);
      const existing = rows[0];
      if (!existing) {
        return null;
      }
      const now = new Date();
      await tx
        .update(botsBots)
        .set({ sdkSessionId, updatedAt: now })
        .where(eq(botsBots.id, botId));
      return { ...existing, sdkSessionId, updatedAt: now };
    });
    return updatedRow ? this.hydrateBotRecord(updatedRow) : null;
  }

  async createDerivedBot(
    input: CreateDerivedBotInput,
  ): Promise<CreateDerivedBotResult> {
    const now = new Date();
    const botId = randomUUID();
    const botRow = {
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
      isDefault: false,
      sdkSessionId: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.db.insert(botsBots).values(botRow);
    return { bot: toBotDto(botRow) };
  }

  async updateBot(
    botId: string,
    userId: string,
    patch: BotUpdatePatch,
  ): Promise<BotDto | null> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(botsBots)
        .where(
          and(
            eq(botsBots.id, botId),
            eq(botsBots.userId, userId),
            isNull(botsBots.deletedAt),
          ),
        )
        .limit(1);
      const existing = rows[0];
      if (!existing) {
        return null;
      }
      const now = new Date();
      const nextValues = {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined
          ? { description: patch.description }
          : {}),
        ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
        ...(patch.systemPrompt !== undefined
          ? { systemPrompt: patch.systemPrompt }
          : {}),
        ...(patch.memoryNotes !== undefined
          ? { memoryNotes: patch.memoryNotes }
          : {}),
        ...(patch.executionEnabled !== undefined
          ? { executionEnabled: patch.executionEnabled }
          : {}),
        ...(patch.webSearchEnabled !== undefined
          ? { webSearchEnabled: patch.webSearchEnabled }
          : {}),
        ...(patch.targetPreference !== undefined
          ? { targetPreference: patch.targetPreference }
          : {}),
        ...(patch.preferredMachineId !== undefined
          ? { preferredMachineId: patch.preferredMachineId }
          : {}),
        updatedAt: now,
      };
      await tx.update(botsBots).set(nextValues).where(eq(botsBots.id, botId));
      return this.hydrateBotDto({ ...existing, ...nextValues });
    });
  }

  async resetBotToDefaults(
    botId: string,
    userId: string,
  ): Promise<BotDto | null> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(botsBots)
        .where(
          and(
            eq(botsBots.id, botId),
            eq(botsBots.userId, userId),
            isNull(botsBots.deletedAt),
          ),
        )
        .limit(1);
      const existing = rows[0];
      if (!existing) {
        return null;
      }
      const now = new Date();
      const defaults = buildResetBotValues(existing.isDefault);
      const nextValues = {
        ...defaults,
        updatedAt: now,
      };
      await tx.update(botsBots).set(nextValues).where(eq(botsBots.id, botId));
      await tx.delete(botsBotSkills).where(eq(botsBotSkills.botId, botId));
      const map = await this.connectors.loadBotConnectorIdsMap([botId]);
      return toBotDto({ ...existing, ...nextValues }, map.get(botId) ?? [], []);
    });
  }

  async deleteBot(botId: string, userId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(botsBots)
        .where(
          and(
            eq(botsBots.id, botId),
            eq(botsBots.userId, userId),
            isNull(botsBots.deletedAt),
          ),
        )
        .limit(1);

      const bot = rows[0];
      if (!bot) {
        return false;
      }
      if (bot.isDefault) {
        throw new DefaultBotProtectedError();
      }
      const now = new Date();
      await tx
        .update(botsBots)
        .set({ deletedAt: now, updatedAt: now })
        .where(eq(botsBots.id, botId));
      await tx.delete(botsBotSkills).where(eq(botsBotSkills.botId, botId));
      await cascadeDeleteRoutinesByTargetTx(tx, 'bot', botId, userId, now);
      await cascadeDeleteChannelBindingsByTargetTx(tx, 'bot', botId, userId);
      return true;
    });
  }

  listGroupsByUserId(userId: string): Promise<GroupDto[]> { return this.groups.listByUserId(userId); }
  findGroupByIdForUser(groupId: string, userId: string): Promise<GroupDto | null> { return this.groups.findByIdForUser(groupId, userId); }
  createGroup(input: CreateGroupInput): Promise<GroupDto> { return this.groups.create(input); }
  updateGroup(groupId: string, userId: string, patch: GroupUpdatePatch): Promise<GroupDto | null> { return this.groups.update(groupId, userId, patch); }
  deleteGroup(groupId: string, userId: string): Promise<boolean> { return this.groups.delete(groupId, userId); }
  removeBotFromGroups(botId: string, userId: string): Promise<RemoveBotFromGroupsResult> { return this.groups.removeBotFromGroups(botId, userId); }

  appendTranscriptEntries(input: { projectKey: string; sessionId: string; subpath: string; entries: TranscriptEntryInsert[] }): Promise<void> { return this.transcript.appendEntries(input); }
  loadTranscriptEntries(input: { sessionId: string; subpath: string }): Promise<string[] | null> { return this.transcript.loadEntries(input); }
  listTranscriptSubkeys(sessionId: string): Promise<string[]> { return this.transcript.listSubkeys(sessionId); }
  listTranscriptSessions(projectKey: string): Promise<Array<{ sessionId: string; mtime: number }>> { return this.transcript.listSessions(projectKey); }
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
  deleteConnector(id: string, userId: string): Promise<boolean> { return this.connectors.delete(id, userId); }
  async setBotConnectors(botId: string, userId: string, connectorIds: readonly string[]): Promise<BotDto | null> {
    const row = await this.connectors.setBotConnectors(botId, userId, connectorIds);
    return row ? this.hydrateBotDto(row) : null;
  }

  listSkillsByUserId(userId: string): Promise<SkillDto[]> { return this.skills.listByUserId(userId); }
  listSkillsByIds(userId: string, ids: readonly string[]): Promise<SkillDto[]> { return this.skills.listByIds(userId, ids); }
  findSkillByIdForUser(id: string, userId: string): Promise<SkillDto | null> { return this.skills.findByIdForUser(id, userId); }
  findSkillBySlugForUser(slug: string, userId: string): Promise<SkillDto | null> { return this.skills.findBySlugForUser(slug, userId); }
  createSkill(input: CreateSkillInput): Promise<SkillDto> { return this.skills.create(input); }
  updateSkill(id: string, userId: string, patch: UpdateSkillPatch): Promise<SkillDto | null> { return this.skills.update(id, userId, patch); }
  deleteSkill(id: string, userId: string): Promise<DeleteSkillResult> { return this.skills.delete(id, userId); }
  async setBotSkills(botId: string, userId: string, skillIds: readonly string[]): Promise<BotDto | null> {
    const row = await this.skills.setBotSkills(botId, userId, skillIds);
    return row ? this.hydrateBotDto(row) : null;
  }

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
  tryConsumeAutomaticRunQuota(input: ConsumeAutomaticRunQuotaInput): Promise<boolean> { return this.routines.tryConsumeAutomaticRunQuota(input); }
}

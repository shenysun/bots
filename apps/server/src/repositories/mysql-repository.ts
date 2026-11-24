import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, isNull } from 'drizzle-orm';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import type { BotDto, ThreadDto } from '@bots/protocol';
import {
  botsAuthSessions,
  botsBots,
  botsThreads,
  botsUsers,
} from '../db/schema.js';
import {
  buildResetBotValues,
  DEFAULT_BOT_CAPABILITIES,
  DEFAULT_PRIME_BOT_CONFIG,
} from './bot-defaults.js';
import {
  toBotDto,
  toThreadDto,
  toThreadRecord,
  toUserRecord,
} from './mappers.js';
import { MySqlSandboxHelpers } from './mysql-sandboxes.js';
import { MySqlTranscriptHelpers } from './mysql-transcript.js';
import {
  DefaultBotProtectedError,
  EmailAlreadyExistsError,
  type AuthSessionRecord,
  type BotsRepository,
  type BotUpdatePatch,
  type CloudSandboxRecord,
  type CloudSandboxStatus,
  type CreateDerivedBotInput,
  type CreateDerivedBotResult,
  type CreateUserWithDefaultBotInput,
  type CreateUserWithDefaultBotResult,
  type ThreadRecord,
  type TranscriptEntryInsert,
  type UpsertCloudSandboxInput,
  type UserRecord,
} from './types.js';

export class MySqlBotsRepository implements BotsRepository {
  private readonly pool: mysql.Pool;
  private readonly db: MySql2Database;
  private readonly transcript: MySqlTranscriptHelpers;
  private readonly sandboxes: MySqlSandboxHelpers;

  constructor(mysqlUrl: string) {
    this.pool = mysql.createPool(mysqlUrl);
    this.db = drizzle(this.pool);
    this.transcript = new MySqlTranscriptHelpers(this.db);
    this.sandboxes = new MySqlSandboxHelpers(this.db);
  }

  async createUserWithDefaultBotAndThread(
    input: CreateUserWithDefaultBotInput,
  ): Promise<CreateUserWithDefaultBotResult> {
    const normalizedEmail = input.email.trim().toLowerCase();
    const now = new Date();
    const userId = randomUUID();
    const botId = randomUUID();
    const threadId = randomUUID();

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
          deletedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        await tx.insert(botsBots).values(defaultBotRow);

        const initialThreadRow = {
          id: threadId,
          botId,
          userId,
          title: 'Welcome to Bots',
          sdkSessionId: null,
          deletedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        await tx.insert(botsThreads).values(initialThreadRow);

        return {
          user: {
            id: userId,
            email: normalizedEmail,
            passwordHash: input.passwordHash,
            displayName: input.displayName,
            createdAt: now.toISOString(),
          },
          defaultBot: toBotDto(defaultBotRow),
          initialThread: toThreadDto(initialThreadRow),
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
    return rows.map(toBotDto);
  }

  async findBotByIdForUser(
    botId: string,
    userId: string,
  ): Promise<BotDto | null> {
    const rows = await this.db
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
    return rows[0] ? toBotDto(rows[0]) : null;
  }

  async createDerivedBotWithInitialThread(
    input: CreateDerivedBotInput,
  ): Promise<CreateDerivedBotResult> {
    const now = new Date();
    const botId = randomUUID();
    const threadId = randomUUID();

    return this.db.transaction(async (tx) => {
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
        isDefault: false,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      await tx.insert(botsBots).values(botRow);

      const threadRow = {
        id: threadId,
        botId,
        userId: input.userId,
        title: input.initialThreadTitle ?? 'New Thread',
        sdkSessionId: null,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      await tx.insert(botsThreads).values(threadRow);

      return {
        bot: toBotDto(botRow),
        initialThread: toThreadDto(threadRow),
      };
    });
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
        updatedAt: now,
      };
      await tx.update(botsBots).set(nextValues).where(eq(botsBots.id, botId));
      return toBotDto({ ...existing, ...nextValues });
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
      return toBotDto({ ...existing, ...nextValues });
    });
  }

  async listThreadsByBotId(botId: string, userId: string): Promise<ThreadDto[]> {
    const rows = await this.db
      .select()
      .from(botsThreads)
      .where(
        and(
          eq(botsThreads.botId, botId),
          eq(botsThreads.userId, userId),
          isNull(botsThreads.deletedAt),
        ),
      )
      .orderBy(desc(botsThreads.updatedAt));
    return rows.map(toThreadDto);
  }

  async createThread(input: {
    botId: string;
    userId: string;
    title?: string;
  }): Promise<ThreadRecord | null> {
    const bot = await this.findBotByIdForUser(input.botId, input.userId);
    if (!bot) {
      return null;
    }
    const now = new Date();
    const row = {
      id: randomUUID(),
      botId: input.botId,
      userId: input.userId,
      title: input.title ?? 'New Thread',
      sdkSessionId: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.db.insert(botsThreads).values(row);
    return toThreadRecord(row);
  }

  async findThreadByIdForUser(
    threadId: string,
    userId: string,
  ): Promise<ThreadRecord | null> {
    const rows = await this.db
      .select()
      .from(botsThreads)
      .where(
        and(
          eq(botsThreads.id, threadId),
          eq(botsThreads.userId, userId),
          isNull(botsThreads.deletedAt),
        ),
      )
      .limit(1);
    return rows[0] ? toThreadRecord(rows[0]) : null;
  }

  async updateThreadSdkSessionId(
    threadId: string,
    userId: string,
    sdkSessionId: string,
  ): Promise<ThreadRecord | null> {
    const now = new Date();
    await this.db
      .update(botsThreads)
      .set({ sdkSessionId, updatedAt: now })
      .where(
        and(
          eq(botsThreads.id, threadId),
          eq(botsThreads.userId, userId),
          isNull(botsThreads.deletedAt),
        ),
      );
    return this.findThreadByIdForUser(threadId, userId);
  }

  async updateThreadTitle(
    threadId: string,
    userId: string,
    title: string,
  ): Promise<ThreadRecord | null> {
    const now = new Date();
    await this.db
      .update(botsThreads)
      .set({ title, updatedAt: now })
      .where(
        and(
          eq(botsThreads.id, threadId),
          eq(botsThreads.userId, userId),
          isNull(botsThreads.deletedAt),
        ),
      );
    return this.findThreadByIdForUser(threadId, userId);
  }

  async softDeleteThread(
    threadId: string,
    userId: string,
  ): Promise<{ botId: string; threadId: string } | null> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(botsThreads)
        .where(
          and(
            eq(botsThreads.id, threadId),
            eq(botsThreads.userId, userId),
            isNull(botsThreads.deletedAt),
          ),
        )
        .limit(1);
      const thread = rows[0];
      if (!thread) {
        return null;
      }
      const now = new Date();
      await tx
        .update(botsThreads)
        .set({ deletedAt: now, updatedAt: now })
        .where(eq(botsThreads.id, threadId));
      return { botId: thread.botId, threadId: thread.id };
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
      return true;
    });
  }

  async appendTranscriptEntries(input: {
    projectKey: string;
    sessionId: string;
    subpath: string;
    entries: TranscriptEntryInsert[];
  }): Promise<void> {
    return this.transcript.appendEntries(input);
  }

  async loadTranscriptEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<string[] | null> {
    return this.transcript.loadEntries(input);
  }

  async listTranscriptSubkeys(sessionId: string): Promise<string[]> {
    return this.transcript.listSubkeys(sessionId);
  }

  async listTranscriptSessions(
    projectKey: string,
  ): Promise<Array<{ sessionId: string; mtime: number }>> {
    return this.transcript.listSessions(projectKey);
  }

  async deleteTranscriptEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<void> {
    return this.transcript.deleteEntries(input);
  }

  async findCloudSandboxByUserId(
    userId: string,
  ): Promise<CloudSandboxRecord | null> {
    return this.sandboxes.findByUserId(userId);
  }

  async upsertCloudSandbox(
    input: UpsertCloudSandboxInput,
  ): Promise<CloudSandboxRecord> {
    return this.sandboxes.upsert(input);
  }

  async updateCloudSandboxStatus(
    userId: string,
    status: CloudSandboxStatus,
  ): Promise<CloudSandboxRecord | null> {
    return this.sandboxes.updateStatus(userId, status);
  }

  async touchCloudSandboxActivity(userId: string): Promise<void> {
    return this.sandboxes.touchActivity(userId);
  }

  async deleteCloudSandboxByUserId(userId: string): Promise<void> {
    return this.sandboxes.deleteByUserId(userId);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

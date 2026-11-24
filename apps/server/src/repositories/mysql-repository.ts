import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import type { BotDto, ThreadDto } from '@bots/protocol';
import {
  botsAuthSessions,
  botsBots,
  botsThreads,
  botsTranscriptEntries,
  botsUsers,
} from '../db/schema.js';
import {
  DefaultBotProtectedError,
  EmailAlreadyExistsError,
  type AuthSessionRecord,
  type BotsRepository,
  type CreateUserWithDefaultBotInput,
  type CreateUserWithDefaultBotResult,
  type ThreadRecord,
  type TranscriptEntryInsert,
  type UserRecord,
} from './types.js';

function toUserRecord(row: typeof botsUsers.$inferSelect): UserRecord {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.passwordHash,
    displayName: row.displayName,
    createdAt: row.createdAt.toISOString(),
  };
}

function toBotDto(row: typeof botsBots.$inferSelect): BotDto {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    description: row.description,
    avatar: row.avatar,
    systemPrompt: row.systemPrompt,
    isDefault: row.isDefault,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toThreadDto(row: typeof botsThreads.$inferSelect): ThreadDto {
  return {
    id: row.id,
    botId: row.botId,
    userId: row.userId,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toThreadRecord(row: typeof botsThreads.$inferSelect): ThreadRecord {
  return {
    ...toThreadDto(row),
    sdkSessionId: row.sdkSessionId ?? null,
  };
}

export class MySqlBotsRepository implements BotsRepository {
  private readonly pool: mysql.Pool;
  private readonly db: MySql2Database;

  constructor(mysqlUrl: string) {
    this.pool = mysql.createPool(mysqlUrl);
    this.db = drizzle(this.pool);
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
          name: 'Prime',
          description:
            'Your personal main Bot. Ask me anything or tell me how to evolve.',
          avatar: 'sparkles',
          systemPrompt:
            'You are Prime, the user’s default personal Bot. Be concise, helpful, and collaborative.',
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
    if (input.entries.length === 0) {
      return;
    }
    const now = new Date();
    await this.db.transaction(async (tx) => {
      for (const entry of input.entries) {
        await tx
          .insert(botsTranscriptEntries)
          .values({
            projectKey: input.projectKey,
            sessionId: input.sessionId,
            subpath: input.subpath,
            entryType: entry.entryType,
            entryKey: entry.entryKey,
            entryJson: entry.entryJson,
            createdAt: now,
          })
          .onDuplicateKeyUpdate({
            set: {
              entryJson: sql`entry_json`,
            },
          });
      }
    });
  }

  async loadTranscriptEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<string[] | null> {
    const rows = await this.db
      .select({ entryJson: botsTranscriptEntries.entryJson })
      .from(botsTranscriptEntries)
      .where(
        and(
          eq(botsTranscriptEntries.sessionId, input.sessionId),
          eq(botsTranscriptEntries.subpath, input.subpath),
        ),
      )
      .orderBy(asc(botsTranscriptEntries.id));

    if (rows.length === 0) {
      return null;
    }
    return rows.map((row) => row.entryJson);
  }

  async listTranscriptSubkeys(sessionId: string): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ subpath: botsTranscriptEntries.subpath })
      .from(botsTranscriptEntries)
      .where(
        and(
          eq(botsTranscriptEntries.sessionId, sessionId),
          ne(botsTranscriptEntries.subpath, ''),
        ),
      )
      .orderBy(asc(botsTranscriptEntries.subpath));
    return rows.map((row) => row.subpath);
  }

  async listTranscriptSessions(
    projectKey: string,
  ): Promise<Array<{ sessionId: string; mtime: number }>> {
    const rows = await this.db
      .select({
        sessionId: botsTranscriptEntries.sessionId,
        maxCreatedAt: sql<Date>`MAX(${botsTranscriptEntries.createdAt})`,
      })
      .from(botsTranscriptEntries)
      .where(
        and(
          eq(botsTranscriptEntries.projectKey, projectKey),
          eq(botsTranscriptEntries.subpath, ''),
        ),
      )
      .groupBy(botsTranscriptEntries.sessionId);

    return rows.map((row) => ({
      sessionId: row.sessionId,
      mtime:
        row.maxCreatedAt instanceof Date
          ? Math.floor(row.maxCreatedAt.getTime())
          : Math.floor(new Date(row.maxCreatedAt).getTime()),
    }));
  }

  async deleteTranscriptEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<void> {
    await this.db
      .delete(botsTranscriptEntries)
      .where(
        and(
          eq(botsTranscriptEntries.sessionId, input.sessionId),
          eq(botsTranscriptEntries.subpath, input.subpath),
        ),
      );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

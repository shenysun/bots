import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import type { BotDto, ThreadDto } from '@bots/protocol';
import { botsThreads } from '../db/schema.js';
import { toThreadDto, toThreadRecord } from './mappers.js';
import type { ThreadRecord } from './types.js';

/** MySQL persistence helpers for Threads, matching `MySqlSandboxHelpers`. */
export class MySqlThreadHelpers {
  constructor(private readonly db: MySql2Database) {}

  async listByBotId(botId: string, userId: string): Promise<ThreadDto[]> {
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

  async create(
    input: { botId: string; userId: string; title?: string },
    findBot: (botId: string, userId: string) => Promise<BotDto | null>,
  ): Promise<ThreadRecord | null> {
    const bot = await findBot(input.botId, input.userId);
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

  async findByIdForUser(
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

  async updateSdkSessionId(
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
    return this.findByIdForUser(threadId, userId);
  }

  async updateTitle(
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
    return this.findByIdForUser(threadId, userId);
  }

  async softDelete(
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
}

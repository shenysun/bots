import { eq } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { botsCloudSandboxes } from '../db/schema.js';
import type {
  CloudSandboxRecord,
  CloudSandboxStatus,
  UpsertCloudSandboxInput,
} from './types.js';

function toCloudSandboxRecord(
  row: typeof botsCloudSandboxes.$inferSelect,
): CloudSandboxRecord {
  return {
    userId: row.userId,
    sandboxId: row.sandboxId,
    workspaceRoot: row.workspaceRoot,
    status: row.status as CloudSandboxStatus,
    lastActiveAt: row.lastActiveAt,
    statusUpdatedAt: row.statusUpdatedAt,
    createdAt: row.createdAt,
  };
}

export class MySqlSandboxHelpers {
  constructor(private readonly db: MySql2Database) {}

  async findByUserId(userId: string): Promise<CloudSandboxRecord | null> {
    const rows = await this.db
      .select()
      .from(botsCloudSandboxes)
      .where(eq(botsCloudSandboxes.userId, userId))
      .limit(1);
    const row = rows[0];
    return row ? toCloudSandboxRecord(row) : null;
  }

  async upsert(input: UpsertCloudSandboxInput): Promise<CloudSandboxRecord> {
    const now = new Date();
    await this.db
      .insert(botsCloudSandboxes)
      .values({
        userId: input.userId,
        sandboxId: input.sandboxId,
        workspaceRoot: input.workspaceRoot,
        status: input.status,
        lastActiveAt: now,
        statusUpdatedAt: now,
        createdAt: now,
      })
      .onDuplicateKeyUpdate({
        set: {
          sandboxId: input.sandboxId,
          workspaceRoot: input.workspaceRoot,
          status: input.status,
          lastActiveAt: now,
          statusUpdatedAt: now,
        },
      });

    const saved = await this.findByUserId(input.userId);
    if (!saved) {
      throw new Error(
        `Failed to reload cloud sandbox record for user ${input.userId}`,
      );
    }
    return saved;
  }

  async updateStatus(
    userId: string,
    status: CloudSandboxStatus,
  ): Promise<CloudSandboxRecord | null> {
    const now = new Date();
    await this.db
      .update(botsCloudSandboxes)
      .set({
        status,
        statusUpdatedAt: now,
        lastActiveAt: now,
      })
      .where(eq(botsCloudSandboxes.userId, userId));
    return this.findByUserId(userId);
  }

  async touchActivity(userId: string): Promise<void> {
    await this.db
      .update(botsCloudSandboxes)
      .set({ lastActiveAt: new Date() })
      .where(eq(botsCloudSandboxes.userId, userId));
  }

  async deleteByUserId(userId: string): Promise<void> {
    await this.db
      .delete(botsCloudSandboxes)
      .where(eq(botsCloudSandboxes.userId, userId));
  }
}

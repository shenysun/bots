import { randomUUID } from 'node:crypto';
import { DesktopPlatformSchema, type DesktopPlatform } from '@bots/protocol';
import { and, asc, eq } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { botsChannelBindings, botsDesktopHosts } from '../db/schema.js';
import type { DesktopHostRecord, UpsertDesktopHostInput } from './types.js';

function parsePlatform(value: string): DesktopPlatform {
  const parsed = DesktopPlatformSchema.safeParse(value);
  return parsed.success ? parsed.data : 'linux';
}

function toDesktopHostRecord(
  row: typeof botsDesktopHosts.$inferSelect,
): DesktopHostRecord {
  return {
    id: row.id,
    userId: row.userId,
    machineId: row.machineId,
    label: row.label,
    platform: parsePlatform(row.platform),
    arch: row.arch,
    appVersion: row.appVersion,
    remoteUseEnabled: row.remoteUseEnabled,
    lastSeenAt: row.lastSeenAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class MySqlDesktopHostHelpers {
  constructor(private readonly db: MySql2Database) {}

  async listByUserId(userId: string): Promise<DesktopHostRecord[]> {
    const rows = await this.db
      .select()
      .from(botsDesktopHosts)
      .where(eq(botsDesktopHosts.userId, userId))
      .orderBy(asc(botsDesktopHosts.createdAt));
    return rows.map(toDesktopHostRecord);
  }

  async find(
    userId: string,
    machineId: string,
  ): Promise<DesktopHostRecord | null> {
    const rows = await this.db
      .select()
      .from(botsDesktopHosts)
      .where(
        and(
          eq(botsDesktopHosts.userId, userId),
          eq(botsDesktopHosts.machineId, machineId),
        ),
      )
      .limit(1);
    const row = rows[0];
    return row ? toDesktopHostRecord(row) : null;
  }

  async upsert(input: UpsertDesktopHostInput): Promise<DesktopHostRecord> {
    const now = new Date();
    await this.db
      .insert(botsDesktopHosts)
      .values({
        id: randomUUID(),
        userId: input.userId,
        machineId: input.machineId,
        label: input.label,
        platform: input.platform,
        arch: input.arch,
        appVersion: input.appVersion,
        remoteUseEnabled: true,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onDuplicateKeyUpdate({
        set: {
          label: input.label,
          platform: input.platform,
          arch: input.arch,
          appVersion: input.appVersion,
          lastSeenAt: now,
          updatedAt: now,
        },
      });

    const saved = await this.find(input.userId, input.machineId);
    if (!saved) {
      throw new Error(
        `Failed to reload desktop host record for machine ${input.machineId}`,
      );
    }
    return saved;
  }

  async updateRemoteUse(
    userId: string,
    machineId: string,
    enabled: boolean,
  ): Promise<DesktopHostRecord | null> {
    const now = new Date();
    await this.db
      .update(botsDesktopHosts)
      .set({
        remoteUseEnabled: enabled,
        updatedAt: now,
      })
      .where(
        and(
          eq(botsDesktopHosts.userId, userId),
          eq(botsDesktopHosts.machineId, machineId),
        ),
      );
    return this.find(userId, machineId);
  }

  async touchLastSeen(
    userId: string,
    machineId: string,
    seenAt: Date = new Date(),
  ): Promise<void> {
    await this.db
      .update(botsDesktopHosts)
      .set({
        lastSeenAt: seenAt,
        updatedAt: seenAt,
      })
      .where(
        and(
          eq(botsDesktopHosts.userId, userId),
          eq(botsDesktopHosts.machineId, machineId),
        ),
      );
  }

  async delete(userId: string, machineId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [res] = await tx
        .delete(botsDesktopHosts)
        .where(
          and(
            eq(botsDesktopHosts.userId, userId),
            eq(botsDesktopHosts.machineId, machineId),
          ),
        );
      if (res.affectedRows === 0) {
        return false;
      }
      await tx
        .update(botsChannelBindings)
        .set({
          preferredMachineId: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(botsChannelBindings.userId, userId),
            eq(botsChannelBindings.preferredMachineId, machineId),
          ),
        );
      return true;
    });
  }
}

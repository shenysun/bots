import { and, asc, eq, inArray, isNotNull, lte } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { botsDigestSettings } from '../db/schema.js';
import {
  truncateDigestError,
  type ClaimDueDigestInput,
  type DigestSettingsRecord,
  type DigestSettingsStore,
  type RecordDigestDeliveryOutcomeInput,
  type UpsertDigestSettingsInput,
} from './digest-types.js';

type DbOrTx =
  | Parameters<Parameters<MySql2Database['transaction']>[0]>[0]
  | MySql2Database;

function mapRow(
  row: typeof botsDigestSettings.$inferSelect,
): DigestSettingsRecord {
  return {
    userId: row.userId,
    enabled: row.enabled,
    deliveryTimeLocal: row.deliveryTimeLocal,
    timezone: row.timezone,
    lookbackHours: row.lookbackHours,
    skipIfEmpty: row.skipIfEmpty,
    channelBindingId: row.channelBindingId ?? null,
    nextDeliveryAt: row.nextDeliveryAt
      ? row.nextDeliveryAt.toISOString()
      : null,
    lastDeliveredAt: row.lastDeliveredAt
      ? row.lastDeliveredAt.toISOString()
      : null,
    lastError: row.lastError ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function clearDigestBindingReferencesTx(
  dbOrTx: DbOrTx,
  userId: string,
  bindingIds: readonly string[],
  now: Date = new Date(),
): Promise<number> {
  if (bindingIds.length === 0) {
    return 0;
  }
  const [result] = await dbOrTx
    .update(botsDigestSettings)
    .set({
      channelBindingId: null,
      enabled: false,
      nextDeliveryAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(botsDigestSettings.userId, userId),
        inArray(botsDigestSettings.channelBindingId, [...bindingIds]),
      ),
    );
  return result.affectedRows;
}

export class MysqlDigestSettingsStore implements DigestSettingsStore {
  constructor(private readonly db: MySql2Database) {}

  async getByUserId(userId: string): Promise<DigestSettingsRecord | null> {
    const rows = await this.db
      .select()
      .from(botsDigestSettings)
      .where(eq(botsDigestSettings.userId, userId))
      .limit(1);
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async upsertByUserId(
    userId: string,
    input: UpsertDigestSettingsInput,
  ): Promise<DigestSettingsRecord> {
    const now = input.now ?? new Date();
    const errorValue =
      input.lastError !== undefined
        ? truncateDigestError(input.lastError)
        : undefined;

    await this.db
      .insert(botsDigestSettings)
      .values({
        userId,
        enabled: input.enabled,
        deliveryTimeLocal: input.deliveryTimeLocal,
        timezone: input.timezone,
        lookbackHours: input.lookbackHours,
        skipIfEmpty: input.skipIfEmpty,
        channelBindingId: input.channelBindingId,
        nextDeliveryAt: input.nextDeliveryAt,
        lastDeliveredAt: input.lastDeliveredAt ?? null,
        lastError: errorValue ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onDuplicateKeyUpdate({
        set: {
          enabled: input.enabled,
          deliveryTimeLocal: input.deliveryTimeLocal,
          timezone: input.timezone,
          lookbackHours: input.lookbackHours,
          skipIfEmpty: input.skipIfEmpty,
          channelBindingId: input.channelBindingId,
          nextDeliveryAt: input.nextDeliveryAt,
          ...(input.lastDeliveredAt !== undefined
            ? { lastDeliveredAt: input.lastDeliveredAt }
            : {}),
          ...(errorValue !== undefined ? { lastError: errorValue } : {}),
          updatedAt: now,
        },
      });

    const saved = await this.getByUserId(userId);
    if (!saved) {
      throw new Error(`Failed to reload digest settings for user ${userId}`);
    }
    return saved;
  }

  async listDue(now: Date, limit = 50): Promise<DigestSettingsRecord[]> {
    const boundedLimit = Math.max(1, limit);
    const rows = await this.db
      .select()
      .from(botsDigestSettings)
      .where(
        and(
          eq(botsDigestSettings.enabled, true),
          isNotNull(botsDigestSettings.nextDeliveryAt),
          lte(botsDigestSettings.nextDeliveryAt, now),
        ),
      )
      .orderBy(
        asc(botsDigestSettings.nextDeliveryAt),
        asc(botsDigestSettings.userId),
      )
      .limit(boundedLimit);
    return rows.map(mapRow);
  }

  async claimDue(
    input: ClaimDueDigestInput,
  ): Promise<DigestSettingsRecord | null> {
    const [result] = await this.db
      .update(botsDigestSettings)
      .set({
        nextDeliveryAt: input.nextDeliveryAt,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(botsDigestSettings.userId, input.userId),
          eq(botsDigestSettings.enabled, true),
          eq(botsDigestSettings.nextDeliveryAt, input.expectedNextDeliveryAt),
        ),
      );
    if (result.affectedRows !== 1) {
      return null;
    }
    return this.getByUserId(input.userId);
  }

  async recordDeliveryOutcome(
    userId: string,
    input: RecordDigestDeliveryOutcomeInput,
  ): Promise<DigestSettingsRecord | null> {
    const now = input.now ?? new Date();
    const [result] = await this.db
      .update(botsDigestSettings)
      .set({
        ...(input.lastDeliveredAt !== undefined
          ? { lastDeliveredAt: input.lastDeliveredAt }
          : {}),
        lastError: truncateDigestError(input.lastError),
        updatedAt: now,
      })
      .where(eq(botsDigestSettings.userId, userId));
    if (result.affectedRows !== 1) {
      return null;
    }
    return this.getByUserId(userId);
  }

  clearBindingReferences(
    userId: string,
    bindingIds: readonly string[],
    now: Date = new Date(),
  ): Promise<number> {
    return clearDigestBindingReferencesTx(this.db, userId, bindingIds, now);
  }
}

import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { botsPushSubscriptions } from '../db/schema.js';
import {
  hashPushEndpoint,
  MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  PushSubscriptionLimitExceededError,
  PushSubscriptionOwnershipError,
  type PushSubscriptionRecord,
  type PushSubscriptionStore,
  type UpsertPushSubscriptionInput,
} from './push-types.js';

function toRecord(
  row: typeof botsPushSubscriptions.$inferSelect,
): PushSubscriptionRecord {
  return {
    id: row.id,
    userId: row.userId,
    endpoint: row.endpoint,
    endpointHash: row.endpointHash,
    p256dh: row.p256dh,
    auth: row.auth,
    deviceLabel: row.deviceLabel ?? null,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
  };
}

export class MysqlPushSubscriptionStore implements PushSubscriptionStore {
  private readonly maxPerUser: number;

  constructor(
    private readonly db: MySql2Database,
    maxPerUser = MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  ) {
    this.maxPerUser = maxPerUser;
  }

  async upsert(
    input: UpsertPushSubscriptionInput,
  ): Promise<PushSubscriptionRecord> {
    const endpointHash = hashPushEndpoint(input.endpoint);
    const now = new Date();

    const [existing] = await this.db
      .select()
      .from(botsPushSubscriptions)
      .where(eq(botsPushSubscriptions.endpointHash, endpointHash))
      .limit(1);

    if (existing) {
      if (existing.userId !== input.userId) {
        throw new PushSubscriptionOwnershipError();
      }
      const nextDeviceLabel =
        input.deviceLabel !== undefined
          ? input.deviceLabel
          : existing.deviceLabel;
      await this.db
        .update(botsPushSubscriptions)
        .set({
          endpoint: input.endpoint,
          p256dh: input.p256dh,
          auth: input.auth,
          deviceLabel: nextDeviceLabel,
          lastSeenAt: now,
        })
        .where(
          and(
            eq(botsPushSubscriptions.id, existing.id),
            eq(botsPushSubscriptions.userId, input.userId),
          ),
        );
      return toRecord({
        ...existing,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        deviceLabel: nextDeviceLabel,
        lastSeenAt: now,
      });
    }

    const count = await this.countByUserId(input.userId);
    if (count >= this.maxPerUser) {
      throw new PushSubscriptionLimitExceededError(this.maxPerUser);
    }

    const id = randomUUID();
    const record: PushSubscriptionRecord = {
      id,
      userId: input.userId,
      endpoint: input.endpoint,
      endpointHash,
      p256dh: input.p256dh,
      auth: input.auth,
      deviceLabel: input.deviceLabel ?? null,
      createdAt: now,
      lastSeenAt: now,
    };

    await this.db.insert(botsPushSubscriptions).values({
      id: record.id,
      userId: record.userId,
      endpoint: record.endpoint,
      endpointHash: record.endpointHash,
      p256dh: record.p256dh,
      auth: record.auth,
      deviceLabel: record.deviceLabel,
      createdAt: record.createdAt,
      lastSeenAt: record.lastSeenAt,
    });

    return record;
  }

  async listByUserId(userId: string): Promise<PushSubscriptionRecord[]> {
    const rows = await this.db
      .select()
      .from(botsPushSubscriptions)
      .where(eq(botsPushSubscriptions.userId, userId))
      .orderBy(asc(botsPushSubscriptions.createdAt));
    return rows.map(toRecord);
  }

  async countByUserId(userId: string): Promise<number> {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(botsPushSubscriptions)
      .where(eq(botsPushSubscriptions.userId, userId));
    return Number(row?.count ?? 0);
  }

  async deleteByEndpointForUser(
    endpoint: string,
    userId: string,
  ): Promise<boolean> {
    const endpointHash = hashPushEndpoint(endpoint);
    const [result] = await this.db
      .delete(botsPushSubscriptions)
      .where(
        and(
          eq(botsPushSubscriptions.endpointHash, endpointHash),
          eq(botsPushSubscriptions.userId, userId),
        ),
      );
    return (result?.affectedRows ?? 0) > 0;
  }

  async deleteAllByUserId(userId: string): Promise<number> {
    const [result] = await this.db
      .delete(botsPushSubscriptions)
      .where(eq(botsPushSubscriptions.userId, userId));
    return result?.affectedRows ?? 0;
  }

  async deleteById(id: string): Promise<boolean> {
    const [result] = await this.db
      .delete(botsPushSubscriptions)
      .where(eq(botsPushSubscriptions.id, id));
    return (result?.affectedRows ?? 0) > 0;
  }
}

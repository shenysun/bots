import { randomUUID } from 'node:crypto';
import {
  hashPushEndpoint,
  MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  PushSubscriptionLimitExceededError,
  PushSubscriptionOwnershipError,
  type PushSubscriptionRecord,
  type PushSubscriptionStore,
  type UpsertPushSubscriptionInput,
} from './push-types.js';

export class InMemoryPushSubscriptionStore implements PushSubscriptionStore {
  private readonly byId = new Map<string, PushSubscriptionRecord>();
  private readonly idByEndpointHash = new Map<string, string>();
  private readonly maxPerUser: number;

  constructor(maxPerUser = MAX_PUSH_SUBSCRIPTIONS_PER_USER) {
    this.maxPerUser = maxPerUser;
  }

  async upsert(
    input: UpsertPushSubscriptionInput,
  ): Promise<PushSubscriptionRecord> {
    const endpointHash = hashPushEndpoint(input.endpoint);
    const existingId = this.idByEndpointHash.get(endpointHash);
    const now = new Date();

    if (existingId) {
      const existing = this.byId.get(existingId)!;
      if (existing.userId !== input.userId) {
        throw new PushSubscriptionOwnershipError();
      }
      const updated: PushSubscriptionRecord = {
        ...existing,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        deviceLabel:
          input.deviceLabel !== undefined
            ? input.deviceLabel
            : existing.deviceLabel,
        lastSeenAt: now,
      };
      this.byId.set(existing.id, updated);
      return { ...updated };
    }

    const userCount = await this.countByUserId(input.userId);
    if (userCount >= this.maxPerUser) {
      throw new PushSubscriptionLimitExceededError(this.maxPerUser);
    }

    const record: PushSubscriptionRecord = {
      id: randomUUID(),
      userId: input.userId,
      endpoint: input.endpoint,
      endpointHash,
      p256dh: input.p256dh,
      auth: input.auth,
      deviceLabel: input.deviceLabel ?? null,
      createdAt: now,
      lastSeenAt: now,
    };
    this.byId.set(record.id, record);
    this.idByEndpointHash.set(endpointHash, record.id);
    return { ...record };
  }

  async listByUserId(userId: string): Promise<PushSubscriptionRecord[]> {
    const records: PushSubscriptionRecord[] = [];
    for (const record of this.byId.values()) {
      if (record.userId === userId) {
        records.push({ ...record });
      }
    }
    return records.sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );
  }

  async countByUserId(userId: string): Promise<number> {
    let count = 0;
    for (const record of this.byId.values()) {
      if (record.userId === userId) {
        count += 1;
      }
    }
    return count;
  }

  async deleteByEndpointForUser(
    endpoint: string,
    userId: string,
  ): Promise<boolean> {
    const endpointHash = hashPushEndpoint(endpoint);
    const id = this.idByEndpointHash.get(endpointHash);
    if (!id) {
      return false;
    }
    const existing = this.byId.get(id);
    if (!existing || existing.userId !== userId) {
      return false;
    }
    this.byId.delete(id);
    this.idByEndpointHash.delete(endpointHash);
    return true;
  }

  async deleteAllByUserId(userId: string): Promise<number> {
    let removed = 0;
    for (const [id, record] of this.byId.entries()) {
      if (record.userId === userId) {
        this.byId.delete(id);
        this.idByEndpointHash.delete(record.endpointHash);
        removed += 1;
      }
    }
    return removed;
  }

  async deleteById(id: string): Promise<boolean> {
    const existing = this.byId.get(id);
    if (!existing) {
      return false;
    }
    this.byId.delete(id);
    this.idByEndpointHash.delete(existing.endpointHash);
    return true;
  }
}

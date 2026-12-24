import { createHash } from 'node:crypto';

export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;

export class PushSubscriptionLimitExceededError extends Error {
  constructor(limit: number = MAX_PUSH_SUBSCRIPTIONS_PER_USER) {
    super(`Maximum of ${limit} push subscriptions per user reached`);
    this.name = 'PushSubscriptionLimitExceededError';
  }
}

export class PushSubscriptionOwnershipError extends Error {
  constructor(message = 'Push subscription endpoint belongs to another user') {
    super(message);
    this.name = 'PushSubscriptionOwnershipError';
  }
}

export interface PushSubscriptionRecord {
  id: string;
  userId: string;
  endpoint: string;
  endpointHash: string;
  p256dh: string;
  auth: string;
  deviceLabel: string | null;
  createdAt: Date;
  lastSeenAt: Date;
}

export interface UpsertPushSubscriptionInput {
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  deviceLabel?: string | null;
}

export interface PushSubscriptionStore {
  upsert(input: UpsertPushSubscriptionInput): Promise<PushSubscriptionRecord>;
  listByUserId(userId: string): Promise<PushSubscriptionRecord[]>;
  countByUserId(userId: string): Promise<number>;
  deleteByEndpointForUser(endpoint: string, userId: string): Promise<boolean>;
  deleteAllByUserId(userId: string): Promise<number>;
  deleteById(id: string): Promise<boolean>;
}

export function hashPushEndpoint(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex');
}

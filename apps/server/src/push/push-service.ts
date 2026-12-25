import * as webPush from 'web-push';
import type {
  MachineActivityNotifiedKind,
  PushCapability,
  PushSubscriptionInput,
} from '@bots/protocol';
import type {
  PushSubscriptionRecord,
  PushSubscriptionStore,
} from '../repositories/push-types.js';
import { validatePushEndpoint } from './validation.js';

export type PushNotificationKind =
  | 'execution_approval'
  | MachineActivityNotifiedKind;

export const UNCONFIGURED_PUSH_CAPABILITY: PushCapability = {
  configured: false,
  vapidPublicKey: null,
  subscribed: false,
  subscriptionCount: 0,
};

export interface PushPayload {
  title: string;
  body: string;
  sessionId?: string;
  url?: string;
  tag?: string;
  kind?: PushNotificationKind;
}

export interface PushConfig {
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  subject?: string;
}

export interface PushSendResult {
  sent: number;
  pruned: number;
  failed: number;
}

export type PushSenderFn = (
  subscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  },
  payload: string,
) => Promise<unknown>;

export interface PushServiceOptions {
  store: PushSubscriptionStore;
  config?: PushConfig;
  sender?: PushSenderFn;
}

const DEFAULT_VAPID_SUBJECT = 'mailto:admin@localhost';
const MAX_PUSH_TITLE_CHARS = 120;
const MAX_PUSH_BODY_CHARS = 240;

function truncate(value: string, maxLen: number): string {
  const cleaned = value.trim();
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLen - 3)}...`;
}

function getErrorStatusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === 'number' ? statusCode : undefined;
}

export class PushNotConfiguredError extends Error {
  constructor(message = 'Web Push is not configured on this server') {
    super(message);
    this.name = 'PushNotConfiguredError';
  }
}

export class PushService {
  private readonly store: PushSubscriptionStore;
  private readonly publicKey: string | null;
  private readonly configured: boolean;
  private readonly sender: PushSenderFn | null;

  constructor(options: PushServiceOptions) {
    this.store = options.store;
    const publicKey = options.config?.vapidPublicKey?.trim() || null;
    const privateKey = options.config?.vapidPrivateKey?.trim() || null;
    const subject = options.config?.subject?.trim() || DEFAULT_VAPID_SUBJECT;

    if (publicKey && privateKey) {
      this.publicKey = publicKey;
      this.configured = true;
      if (options.sender) {
        this.sender = options.sender;
      } else {
        webPush.setVapidDetails(subject, publicKey, privateKey);
        this.sender = (sub, payload) =>
          webPush.sendNotification(sub, payload, { TTL: 60 * 60 });
      }
    } else {
      this.publicKey = null;
      this.configured = false;
      this.sender = null;
    }
  }

  isConfigured(): boolean {
    return this.configured;
  }

  async getCapability(userId?: string): Promise<PushCapability> {
    if (!this.configured) {
      return UNCONFIGURED_PUSH_CAPABILITY;
    }
    if (!userId) {
      return {
        configured: true,
        vapidPublicKey: this.publicKey,
      };
    }
    const count = await this.store.countByUserId(userId);
    return {
      configured: true,
      vapidPublicKey: this.publicKey,
      subscribed: count > 0,
      subscriptionCount: count,
    };
  }

  async subscribe(
    userId: string,
    input: PushSubscriptionInput,
  ): Promise<{
    subscription: PushSubscriptionRecord;
    capability: PushCapability;
  }> {
    if (!this.configured) {
      throw new PushNotConfiguredError();
    }
    const normalizedEndpoint = validatePushEndpoint(input.endpoint);
    const subscription = await this.store.upsert({
      userId,
      endpoint: normalizedEndpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      deviceLabel: input.deviceLabel ?? null,
    });
    const capability = await this.getCapability(userId);
    return { subscription, capability };
  }

  async unsubscribe(
    userId: string,
    endpoint: string,
  ): Promise<{ removed: boolean; capability: PushCapability }> {
    const normalizedEndpoint = validatePushEndpoint(endpoint);
    const removed = await this.store.deleteByEndpointForUser(
      normalizedEndpoint,
      userId,
    );
    const capability = await this.getCapability(userId);
    return { removed, capability };
  }

  async cleanupUser(userId: string): Promise<number> {
    return this.store.deleteAllByUserId(userId);
  }

  async sendToUser(
    userId: string,
    payload: PushPayload,
  ): Promise<PushSendResult> {
    if (!this.configured || !this.sender) {
      return { sent: 0, pruned: 0, failed: 0 };
    }

    const subscriptions = await this.store.listByUserId(userId);
    if (subscriptions.length === 0) {
      return { sent: 0, pruned: 0, failed: 0 };
    }

    const body = JSON.stringify({
      title: truncate(payload.title, MAX_PUSH_TITLE_CHARS),
      body: truncate(payload.body, MAX_PUSH_BODY_CHARS),
      ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
      ...(payload.url ? { url: payload.url } : {}),
      ...(payload.tag ? { tag: payload.tag } : {}),
      ...(payload.kind ? { kind: payload.kind } : {}),
    });

    const sender = this.sender;
    const outcomes = await Promise.allSettled(
      subscriptions.map(async (sub) => {
        try {
          await sender(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            body,
          );
          return 'sent' as const;
        } catch (error) {
          const statusCode = getErrorStatusCode(error);
          if (statusCode === 404 || statusCode === 410) {
            await this.store.deleteById(sub.id);
            return 'pruned' as const;
          }
          return 'failed' as const;
        }
      }),
    );

    let sent = 0;
    let pruned = 0;
    let failed = 0;
    for (const outcome of outcomes) {
      if (outcome.status === 'fulfilled') {
        if (outcome.value === 'sent') sent += 1;
        else if (outcome.value === 'pruned') pruned += 1;
        else failed += 1;
      } else {
        failed += 1;
      }
    }
    return { sent, pruned, failed };
  }
}

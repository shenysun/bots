import { describe, expect, it, vi } from 'vitest';
import type { ErrorCode } from '@bots/protocol';
import {
  PushEndpointValidationError,
  PushNotConfiguredError,
  PushService,
  validatePushEndpoint,
} from '../push/index.js';
import {
  PushSubscriptionLimitExceededError,
  PushSubscriptionOwnershipError,
} from '../repositories/push-types.js';
import { InMemoryPushSubscriptionStore as MemoryPushStore } from '../repositories/memory-push.js';
import {
  handlePushStatus,
  handlePushSubscribe,
  handlePushUnsubscribe,
  type PushHandlerContext,
} from '../ws/handlers/push.js';

const VALID_CONFIG = {
  vapidPublicKey: 'test-public-key',
  vapidPrivateKey: 'test-private-key',
  subject: 'mailto:test@example.com',
};

function makeSubInput(endpoint: string, label?: string) {
  return {
    endpoint,
    keys: {
      p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    },
    ...(label ? { deviceLabel: label } : {}),
  };
}

function makeHandlerContext(
  userId: string,
  rawParams: unknown,
  pushService?: PushService,
) {
  let okPayload: unknown = undefined;
  let errPayload: { code: ErrorCode; message: string } | null = null;
  const ctx: PushHandlerContext = {
    conn: { userId },
    pushService,
    reply: {
      ok: (data) => {
        okPayload = data;
      },
      error: (code, message) => {
        errPayload = { code, message };
      },
      params: (schema, message) => {
        const parsed = schema.safeParse(rawParams);
        if (!parsed.success) {
          errPayload = { code: 'VALIDATION_ERROR', message };
          return null;
        }
        return parsed.data;
      },
    },
  };
  return {
    ctx,
    getOk: () => okPayload,
    getError: () => errPayload,
  };
}

describe('validatePushEndpoint', () => {
  it('accepts valid HTTPS public endpoints', () => {
    expect(
      validatePushEndpoint('https://fcm.googleapis.com/fcm/send/abc123'),
    ).toBe('https://fcm.googleapis.com/fcm/send/abc123');
    expect(
      validatePushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x'),
    ).toBe('https://updates.push.services.mozilla.com/wpush/v2/x');
  });

  it('rejects non-HTTPS, credentials, and private/loopback SSRF hosts', () => {
    const invalid = [
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://user:pass@fcm.googleapis.com/fcm/send/abc',
      'https://localhost/push',
      'https://sub.localhost/push',
      'https://127.0.0.1/push',
      'https://10.0.0.5/push',
      'https://169.254.169.254/latest/meta-data/',
      'https://172.16.0.1/push',
      'https://192.168.1.1/push',
      'https://[::1]/push',
      'https://[fc00::1]/push',
      'https://[::ffff:127.0.0.1]/push',
      'not-a-url',
      '',
    ];
    for (const url of invalid) {
      expect(() => validatePushEndpoint(url), url).toThrow(
        PushEndpointValidationError,
      );
    }
  });
});

describe('PushService & InMemoryPushSubscriptionStore', () => {
  it('disables cleanly when VAPID keys are unset', async () => {
    const store = new MemoryPushStore();
    const service = new PushService({ store, config: {} });

    expect(service.isConfigured()).toBe(false);
    expect(await service.getCapability('user-1')).toEqual({
      configured: false,
      vapidPublicKey: null,
      subscribed: false,
      subscriptionCount: 0,
    });
    await expect(
      service.subscribe('user-1', makeSubInput('https://push.example.com/1')),
    ).rejects.toThrow(PushNotConfiguredError);
    expect(
      await service.sendToUser('user-1', { title: 'Hi', body: 'World' }),
    ).toEqual({ sent: 0, pruned: 0, failed: 0 });
  });

  it('enforces cross-user ownership on subscribe and unsubscribe', async () => {
    const store = new MemoryPushStore();
    const service = new PushService({
      store,
      config: VALID_CONFIG,
      sender: vi.fn(async () => undefined),
    });

    const endpoint = 'https://push.example.com/shared-device';
    await service.subscribe('user-a', makeSubInput(endpoint, 'MacBook'));

    await expect(
      service.subscribe('user-b', makeSubInput(endpoint, 'Other')),
    ).rejects.toThrow(PushSubscriptionOwnershipError);

    const unsubByB = await service.unsubscribe('user-b', endpoint);
    expect(unsubByB.removed).toBe(false);
    expect(await store.countByUserId('user-a')).toBe(1);

    const unsubByA = await service.unsubscribe('user-a', endpoint);
    expect(unsubByA.removed).toBe(true);
    expect(await store.countByUserId('user-a')).toBe(0);
  });

  it('enforces per-user subscription cap while allowing updates to existing endpoints', async () => {
    const store = new MemoryPushStore(2);
    const service = new PushService({
      store,
      config: VALID_CONFIG,
      sender: vi.fn(async () => undefined),
    });

    await service.subscribe('user-a', makeSubInput('https://push.example.com/1'));
    await service.subscribe('user-a', makeSubInput('https://push.example.com/2'));

    // Updating an existing endpoint succeeds even at the cap.
    const updated = await service.subscribe(
      'user-a',
      makeSubInput('https://push.example.com/1', 'Renamed'),
    );
    expect(updated.subscription.deviceLabel).toBe('Renamed');
    expect(await store.countByUserId('user-a')).toBe(2);

    // Adding a third endpoint fails with PushSubscriptionLimitExceededError.
    await expect(
      service.subscribe('user-a', makeSubInput('https://push.example.com/3')),
    ).rejects.toThrow(PushSubscriptionLimitExceededError);
  });

  it('cleans up only the specified user subscriptions on logout', async () => {
    const store = new MemoryPushStore();
    const service = new PushService({
      store,
      config: VALID_CONFIG,
      sender: vi.fn(async () => undefined),
    });

    await service.subscribe('user-a', makeSubInput('https://push.example.com/a1'));
    await service.subscribe('user-a', makeSubInput('https://push.example.com/a2'));
    await service.subscribe('user-b', makeSubInput('https://push.example.com/b1'));

    expect(await service.cleanupUser('user-a')).toBe(2);
    expect(await store.countByUserId('user-a')).toBe(0);
    expect(await store.countByUserId('user-b')).toBe(1);
  });

  it('prunes 404 and 410 endpoints on send failure and keeps transient failures', async () => {
    const store = new MemoryPushStore();
    const sender = vi.fn(async (sub: { endpoint: string }) => {
      if (sub.endpoint.endsWith('/gone')) {
        throw Object.assign(new Error('Gone'), { statusCode: 410 });
      }
      if (sub.endpoint.endsWith('/missing')) {
        throw Object.assign(new Error('Not Found'), { statusCode: 404 });
      }
      if (sub.endpoint.endsWith('/temp')) {
        throw Object.assign(new Error('Server Error'), { statusCode: 500 });
      }
    });
    const service = new PushService({ store, config: VALID_CONFIG, sender });

    await service.subscribe('user-a', makeSubInput('https://push.example.com/ok'));
    await service.subscribe('user-a', makeSubInput('https://push.example.com/gone'));
    await service.subscribe('user-a', makeSubInput('https://push.example.com/missing'));
    await service.subscribe('user-a', makeSubInput('https://push.example.com/temp'));

    const result = await service.sendToUser('user-a', {
      title: 'Routine failed',
      body: 'Daily digest exited with error',
      kind: 'routine_failed',
      sessionId: 'bot-ops',
    });

    expect(result).toEqual({ sent: 1, pruned: 2, failed: 1 });
    const remaining = await store.listByUserId('user-a');
    expect(remaining.map((r) => r.endpoint).sort()).toEqual([
      'https://push.example.com/ok',
      'https://push.example.com/temp',
    ]);
  });
});

describe('Push WS handlers', () => {
  it('handles push.status, push.subscribe, and push.unsubscribe', async () => {
    const store = new MemoryPushStore();
    const service = new PushService({
      store,
      config: VALID_CONFIG,
      sender: vi.fn(async () => undefined),
    });

    const statusBefore = makeHandlerContext('user-1', {}, service);
    await handlePushStatus(statusBefore.ctx);
    expect(statusBefore.getOk()).toEqual({
      configured: true,
      vapidPublicKey: 'test-public-key',
      subscribed: false,
      subscriptionCount: 0,
    });

    const badSsrf = makeHandlerContext(
      'user-1',
      makeSubInput('https://127.0.0.1/push'),
      service,
    );
    await handlePushSubscribe(badSsrf.ctx);
    expect(badSsrf.getError()?.code).toBe('VALIDATION_ERROR');

    const sub = makeHandlerContext(
      'user-1',
      makeSubInput('https://push.example.com/dev1', 'Phone'),
      service,
    );
    await handlePushSubscribe(sub.ctx);
    expect(sub.getError()).toBeNull();
    expect(sub.getOk()).toMatchObject({
      subscribed: true,
      capability: {
        configured: true,
        subscribed: true,
        subscriptionCount: 1,
      },
    });

    const crossUnsub = makeHandlerContext(
      'user-2',
      { endpoint: 'https://push.example.com/dev1' },
      service,
    );
    await handlePushUnsubscribe(crossUnsub.ctx);
    expect(crossUnsub.getOk()).toMatchObject({ removed: false });

    const unsub = makeHandlerContext(
      'user-1',
      { endpoint: 'https://push.example.com/dev1' },
      service,
    );
    await handlePushUnsubscribe(unsub.ctx);
    expect(unsub.getOk()).toMatchObject({
      removed: true,
      capability: { subscribed: false, subscriptionCount: 0 },
    });
  });
});

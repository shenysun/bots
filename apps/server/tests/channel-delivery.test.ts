import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ChannelBridge } from '../src/channels/channel-bridge.js';
import { ChannelDeliveryError } from '../src/channels/channel-delivery.js';
import { TelegramApiError, TelegramClient } from '../src/channels/telegram-client.js';
import { deriveConnectorEncryptionKey } from '../src/connectors/crypto.js';
import type { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { encryptChannelCredentials } from '../src/repositories/channel-types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import { jsonResponse } from './support/fake-telegram.js';

const ENCRYPTION_KEY = deriveConnectorEncryptionKey(
  'channel-delivery-test-secret-key-1234',
);

function createLogger() {
  const warn = vi.fn();
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: vi.fn(),
  } as unknown as FastifyBaseLogger;
  return { logger, warn };
}

async function createDeliveryHarness(fetchFn: typeof fetch) {
  const repository = new InMemoryBotsRepository();
  const { user } = await repository.createUserWithDefaultBot({
    email: 'delivery@example.com',
    passwordHash: 'hash',
    displayName: 'Delivery User',
  });
  const registry = new WsConnectionRegistry();
  const { logger, warn } = createLogger();
  const orchestrator = {} as SessionOrchestrator;
  const telegramClient = new TelegramClient({ fetchFn });
  const bridge = new ChannelBridge({
    repository,
    registry,
    orchestrator,
    encryptionKey: ENCRYPTION_KEY,
    telegramClient,
    logger,
  });

  async function createChannel(
    opts: { token?: string; enabled?: boolean; encryptedCredentials?: string } = {},
  ) {
    const token = opts.token ?? 'bot-token-valid-123';
    const encryptedCredentials =
      opts.encryptedCredentials ??
      encryptChannelCredentials({ botToken: token }, ENCRYPTION_KEY);
    return repository.channels.createChannel({
      userId: user.id,
      provider: 'telegram',
      name: 'Digest Channel',
      encryptedCredentials,
      credentialHint: 'bot-...123',
      enabled: opts.enabled ?? true,
    });
  }

  return { repository, user, bridge, warn, createChannel };
}

describe('ChannelBridge outbound delivery', () => {
  it('delivers text via Telegram through sendTextOrThrow when channel is enabled', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { bridge, createChannel } = await createDeliveryHarness(
      async (input, init) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return jsonResponse({ ok: true, result: { message_id: 101 } });
      },
    );

    const channel = await createChannel({ token: 'tok-abc-999' });

    await bridge.sendTextOrThrow(channel.id, '42001', 'Morning digest summary');

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain('/bottok-abc-999/sendMessage');
    expect(calls[0]?.body).toMatchObject({
      chat_id: '42001',
      text: 'Morning digest summary',
    });
  });

  it('throws ChannelDeliveryError(channel_not_found) when channel is missing or soft-deleted', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse({ ok: true, result: { message_id: 1 } }),
    );
    const { repository, user, bridge, createChannel } =
      await createDeliveryHarness(fetchSpy);

    await expect(
      bridge.sendTextOrThrow('missing-channel-id', '42001', 'Hello'),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ChannelDeliveryError && err.code === 'channel_not_found',
    );

    const channel = await createChannel();
    await repository.channels.deleteChannel(channel.id, user.id);

    await expect(
      bridge.sendTextOrThrow(channel.id, '42001', 'Hello'),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ChannelDeliveryError && err.code === 'channel_not_found',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('throws ChannelDeliveryError(channel_disabled) when channel is disabled', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse({ ok: true, result: { message_id: 1 } }),
    );
    const { bridge, createChannel } = await createDeliveryHarness(fetchSpy);
    const channel = await createChannel({ enabled: false });

    await expect(
      bridge.sendTextOrThrow(channel.id, '42001', 'Hello'),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ChannelDeliveryError && err.code === 'channel_disabled',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('throws ChannelDeliveryError(send_failed) wrapping Telegram API and credential decryption failures', async () => {
    const { bridge, createChannel } = await createDeliveryHarness(async () =>
      jsonResponse(
        {
          ok: false,
          error_code: 403,
          description: 'Forbidden: bot was blocked by the user',
        },
        403,
      ),
    );
    const channel = await createChannel();

    try {
      await bridge.sendTextOrThrow(channel.id, '42001', 'Morning digest');
      expect.unreachable('Expected ChannelDeliveryError');
    } catch (err) {
      expect(err).toBeInstanceOf(ChannelDeliveryError);
      const deliveryErr = err as ChannelDeliveryError;
      expect(deliveryErr.code).toBe('send_failed');
      expect(deliveryErr.message).toContain(
        'Forbidden: bot was blocked by the user',
      );
      expect(deliveryErr.cause).toBeInstanceOf(TelegramApiError);
    }

    const corruptChannel = await createChannel({
      encryptedCredentials: 'not-valid-ciphertext',
    });
    await expect(
      bridge.sendTextOrThrow(corruptChannel.id, '42001', 'Morning digest'),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ChannelDeliveryError && err.code === 'send_failed',
    );
  });

  it('serializes sends per (channelId, chatId) and does not poison subsequent sends after a strict failure', async () => {
    const timeline: string[] = [];
    let notifyFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callIndex = 0;

    const { bridge, createChannel } = await createDeliveryHarness(
      async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text: string };
        const idx = ++callIndex;
        timeline.push(`start:${idx}:${body.text}`);
        if (idx === 1) {
          notifyFirstStarted();
          await firstBlocked;
          timeline.push(`fail:${idx}:${body.text}`);
          return jsonResponse(
            { ok: false, error_code: 500, description: 'Upstream 500' },
            500,
          );
        }
        timeline.push(`ok:${idx}:${body.text}`);
        return jsonResponse({ ok: true, result: { message_id: 200 + idx } });
      },
    );
    const channel = await createChannel();

    const first = bridge.sendTextOrThrow(channel.id, '777', 'first-strict');
    const second = bridge.sendTextOrThrow(channel.id, '777', 'second-strict');
    const third = bridge.sendText(channel.id, '777', 'third-fire-and-forget');

    await firstStarted;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(timeline).toEqual(['start:1:first-strict']);

    releaseFirst();

    await expect(first).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ChannelDeliveryError && err.code === 'send_failed',
    );
    await expect(second).resolves.toBeUndefined();
    await expect(third).resolves.toBeUndefined();

    expect(timeline).toEqual([
      'start:1:first-strict',
      'fail:1:first-strict',
      'start:2:second-strict',
      'ok:2:second-strict',
      'start:3:third-fire-and-forget',
      'ok:3:third-fire-and-forget',
    ]);
  });

  it('keeps sendText fire-and-forget on Telegram errors and silently skips disabled or missing channels', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(
        { ok: false, error_code: 502, description: 'Bad Gateway' },
        502,
      ),
    );
    const { bridge, warn, createChannel } =
      await createDeliveryHarness(fetchSpy);
    const activeChannel = await createChannel({ enabled: true });
    const disabledChannel = await createChannel({ enabled: false });

    await expect(
      bridge.sendText(activeChannel.id, '42001', 'Live reply'),
    ).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);

    await expect(
      bridge.sendText(disabledChannel.id, '42001', 'Skipped reply'),
    ).resolves.toBeUndefined();
    await expect(
      bridge.sendText('nonexistent-channel', '42001', 'Skipped reply'),
    ).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

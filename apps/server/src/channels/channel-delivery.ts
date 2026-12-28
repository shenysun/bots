import type { FastifyBaseLogger } from 'fastify';
import { decryptChannelCredentials } from '../repositories/channel-types.js';
import type { BotsRepository } from '../repositories/types.js';
import type { TelegramClient } from './telegram-client.js';

export type ChannelDeliveryErrorCode =
  | 'channel_not_found'
  | 'channel_disabled'
  | 'binding_inbound_only'
  | 'send_failed';

export class ChannelDeliveryError extends Error {
  readonly code: ChannelDeliveryErrorCode;

  constructor(
    code: ChannelDeliveryErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ChannelDeliveryError';
    this.code = code;
  }
}

export interface ChannelTextDeliveryDeps {
  readonly repository: Pick<BotsRepository, 'channels'>;
  readonly encryptionKey: Buffer;
  readonly telegramClient: Pick<TelegramClient, 'sendMessage'>;
}

export class ChannelOutboundQueue {
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly logger?: FastifyBaseLogger) {}

  enqueue(
    channelId: string,
    chatId: string,
    task: () => Promise<void>,
  ): Promise<void> {
    return this.enqueueStrict(channelId, chatId, async () => {
      try {
        await task();
      } catch (err) {
        this.logger?.warn(
          { err, channelId, chatId },
          'Channel outbound send failed',
        );
      }
    });
  }

  enqueueStrict<T>(
    channelId: string,
    chatId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const key = `${channelId}\0${chatId}`;
    const prev = this.queues.get(key) ?? Promise.resolve();
    const result = prev.catch(() => undefined).then(() => task());
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, tail);
    void tail.finally(() => {
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    });
    return result;
  }
}

async function resolveActiveBotToken(
  deps: ChannelTextDeliveryDeps,
  channelId: string,
): Promise<string | null> {
  const record = await deps.repository.channels.findChannelById(channelId);
  if (!record || !record.enabled || record.deletedAt !== null) return null;
  const creds = decryptChannelCredentials(
    record.encryptedCredentials,
    deps.encryptionKey,
  );
  return creds?.botToken ?? null;
}

async function isInboundOnlyBinding(
  deps: ChannelTextDeliveryDeps,
  channelId: string,
  chatId: string,
): Promise<boolean> {
  const binding = await deps.repository.channels.findBindingByChannelChat(
    channelId,
    chatId,
  );
  return binding?.inboundOnly === true;
}

export function deliverChannelText(
  queue: ChannelOutboundQueue,
  deps: ChannelTextDeliveryDeps,
  channelId: string,
  chatId: string,
  text: string,
  options?: { botToken?: string; replyToMessageId?: string },
): Promise<void> {
  return queue.enqueue(channelId, chatId, async () => {
    if (await isInboundOnlyBinding(deps, channelId, chatId)) return;
    const token =
      options?.botToken ?? (await resolveActiveBotToken(deps, channelId));
    if (!token) return;
    await deps.telegramClient.sendMessage(token, {
      chatId,
      text,
      replyToMessageId: options?.replyToMessageId,
    });
  });
}

export function deliverChannelTextOrThrow(
  queue: ChannelOutboundQueue,
  deps: ChannelTextDeliveryDeps,
  channelId: string,
  chatId: string,
  text: string,
): Promise<void> {
  return queue.enqueueStrict(channelId, chatId, async () => {
    const record = await deps.repository.channels.findChannelById(channelId);
    if (!record || record.deletedAt !== null) {
      throw new ChannelDeliveryError(
        'channel_not_found',
        `Channel ${channelId} was not found`,
      );
    }
    if (!record.enabled) {
      throw new ChannelDeliveryError(
        'channel_disabled',
        `Channel ${channelId} is disabled`,
      );
    }
    if (await isInboundOnlyBinding(deps, channelId, chatId)) {
      throw new ChannelDeliveryError(
        'binding_inbound_only',
        `Channel binding for chat ${chatId} is inbound-only`,
      );
    }
    let botToken: string | undefined;
    try {
      botToken = decryptChannelCredentials(
        record.encryptedCredentials,
        deps.encryptionKey,
      )?.botToken;
    } catch (err) {
      throw new ChannelDeliveryError(
        'send_failed',
        `Failed to decrypt credentials for channel ${channelId}`,
        { cause: err },
      );
    }
    if (!botToken) {
      throw new ChannelDeliveryError(
        'send_failed',
        `Missing bot token for channel ${channelId}`,
      );
    }
    try {
      await deps.telegramClient.sendMessage(botToken, { chatId, text });
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Channel outbound send failed';
      throw new ChannelDeliveryError('send_failed', message, { cause: err });
    }
  });
}

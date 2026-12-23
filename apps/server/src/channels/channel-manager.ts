import type { FastifyBaseLogger } from 'fastify';
import {
  decryptChannelCredentials,
  type ExternalChannelRecord,
} from '../repositories/channel-types.js';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import { broadcastUserChannels } from './channel-broadcast.js';
import type { ChannelBridge } from './channel-bridge.js';
import {
  TelegramApiError,
  computeTelegramBackoffMs,
  extractTelegramUpdateId,
  type TelegramClient,
} from './telegram-client.js';

interface PollerEntry {
  readonly channelId: string;
  readonly userId: string;
  readonly controller: AbortController;
  readonly loopPromise: Promise<void>;
  releasing?: Promise<void>;
}

export interface ChannelManagerOptions {
  readonly enabled: boolean;
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly encryptionKey: Buffer;
  readonly telegramClient: TelegramClient;
  readonly bridge: ChannelBridge;
  readonly logger?: FastifyBaseLogger;
  readonly pollTimeoutSec?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class ChannelManager {
  private readonly pollers = new Map<string, PollerEntry>();
  private disposed = false;

  constructor(private readonly options: ChannelManagerOptions) {}

  isEnabled(): boolean {
    return this.options.enabled;
  }

  isActive(channelId: string): boolean {
    const entry = this.pollers.get(channelId);
    return entry !== undefined && entry.releasing === undefined;
  }

  async startEnabledChannels(): Promise<void> {
    if (!this.options.enabled || this.disposed) return;
    const records =
      await this.options.repository.channels.listEnabledChannelRecords();
    for (const record of records) {
      await this.startPoller(record);
    }
  }

  async syncChannel(channelId: string): Promise<void> {
    await this.stopChannel(channelId);
    if (!this.options.enabled || this.disposed) return;
    const record =
      await this.options.repository.channels.findChannelById(channelId);
    if (!record || !record.enabled || record.deletedAt !== null) {
      if (record && !record.enabled && record.deletedAt === null) {
        await this.options.bridge
          .getApprovalHook()
          ?.onChannelDisabled?.(record.id);
      }
      if (record && record.status !== 'disconnected') {
        await this.options.repository.channels.updateChannelStatus(
          record.id,
          'disconnected',
          null,
        );
        await broadcastUserChannels(
          this.options.repository,
          this.options.registry,
          record.userId,
        );
      }
      return;
    }
    await this.startPoller(record);
  }

  async stopChannel(channelId: string): Promise<void> {
    const entry = this.pollers.get(channelId);
    if (!entry) return;
    if (entry.releasing) {
      await entry.releasing;
      return;
    }
    const release = (async () => {
      entry.controller.abort();
      this.options.bridge.removeChannel(channelId);
      try {
        await entry.loopPromise;
      } finally {
        if (this.pollers.get(channelId) === entry) {
          this.pollers.delete(channelId);
        }
      }
    })();
    entry.releasing = release;
    await release;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const ids = [...this.pollers.keys()];
    await Promise.all(ids.map((id) => this.stopChannel(id)));
  }

  private async startPoller(record: ExternalChannelRecord): Promise<void> {
    const existing = this.pollers.get(record.id);
    if (existing) {
      if (existing.releasing) {
        await existing.releasing;
      } else {
        return;
      }
    }
    if (!this.options.enabled || this.disposed) return;

    const controller = new AbortController();
    const loopPromise = this.runPollerLoop(record, controller.signal);
    const entry: PollerEntry = {
      channelId: record.id,
      userId: record.userId,
      controller,
      loopPromise,
    };
    this.pollers.set(record.id, entry);
  }

  private async updateStatusAndBroadcast(
    channelId: string,
    userId: string,
    status: ExternalChannelRecord['status'],
    lastError: string | null,
  ): Promise<void> {
    const updated = await this.options.repository.channels.updateChannelStatus(
      channelId,
      status,
      lastError,
    );
    if (updated) {
      await broadcastUserChannels(
        this.options.repository,
        this.options.registry,
        userId,
      );
    }
  }

  private async runPollerLoop(
    initialRecord: ExternalChannelRecord,
    signal: AbortSignal,
  ): Promise<void> {
    const { id: channelId, userId } = initialRecord;
    const creds = decryptChannelCredentials(
      initialRecord.encryptedCredentials,
      this.options.encryptionKey,
    );
    if (!creds?.botToken) {
      await this.updateStatusAndBroadcast(
        channelId,
        userId,
        'error',
        'Stored bot credentials could not be decrypted. Please update the bot token.',
      );
      return;
    }

    const botToken = creds.botToken;
    const pollTimeoutSec = this.options.pollTimeoutSec ?? 25;
    const backoffBaseMs = this.options.backoffBaseMs ?? 1_000;
    const backoffMaxMs = this.options.backoffMaxMs ?? 30_000;

    let currentStatus: ExternalChannelRecord['status'] = 'connecting';
    await this.updateStatusAndBroadcast(channelId, userId, 'connecting', null);

    let botInfo;
    let connectAttempt = 0;
    while (!signal.aborted) {
      try {
        botInfo = await this.options.telegramClient.getMe(botToken, signal);
        this.options.bridge.setBotInfo(channelId, botInfo);
        currentStatus = 'connected';
        await this.updateStatusAndBroadcast(channelId, userId, 'connected', null);
        break;
      } catch (err) {
        if (signal.aborted) return;
        const isUnauthorized = err instanceof TelegramApiError && err.isUnauthorized;
        const message =
          err instanceof Error ? err.message : 'Failed to connect to Telegram';
        currentStatus = 'error';
        await this.updateStatusAndBroadcast(channelId, userId, 'error', message);
        if (isUnauthorized) {
          return;
        }
        const delayMs = computeTelegramBackoffMs(
          connectAttempt++,
          backoffBaseMs,
          backoffMaxMs,
          err instanceof TelegramApiError ? err.retryAfterSec : undefined,
        );
        await abortableSleep(delayMs, signal);
      }
    }

    if (signal.aborted || !botInfo) return;

    let cursor = initialRecord.cursor;
    let backoffAttempt = 0;

    while (!signal.aborted) {
      try {
        const updates = await this.options.telegramClient.getUpdates(
          botToken,
          {
            offset: cursor !== null ? cursor + 1 : undefined,
            timeoutSec: pollTimeoutSec,
            allowedUpdates: ['message', 'callback_query'],
          },
          signal,
        );
        if (signal.aborted) return;

        if (currentStatus !== 'connected') {
          currentStatus = 'connected';
          await this.updateStatusAndBroadcast(channelId, userId, 'connected', null);
        }
        backoffAttempt = 0;

        let hadTransientError = false;
        for (const rawUpdate of updates) {
          if (signal.aborted) return;
          const result = await this.options.bridge.handleTelegramUpdate(
            channelId,
            botToken,
            rawUpdate,
            botInfo,
          );
          if (!result.advanceCursor) {
            hadTransientError = true;
            break;
          }
          const updateId = extractTelegramUpdateId(rawUpdate);
          if (updateId !== null && (cursor === null || updateId >= cursor)) {
            cursor = updateId;
            await this.options.repository.channels.updateChannelCursor(
              channelId,
              updateId,
            );
          }
        }
        if (hadTransientError) {
          await abortableSleep(
            computeTelegramBackoffMs(backoffAttempt++, backoffBaseMs, backoffMaxMs),
            signal,
          );
        }
      } catch (err) {
        if (signal.aborted) return;
        const isConflict = err instanceof TelegramApiError && err.isConflict;
        const lastError = isConflict
          ? 'Telegram 409 Conflict: another poller or webhook is active for this bot token.'
          : err instanceof Error
            ? err.message
            : 'Telegram polling failed';
        currentStatus = 'error';
        await this.updateStatusAndBroadcast(channelId, userId, 'error', lastError);
        const delayMs = computeTelegramBackoffMs(
          backoffAttempt++,
          backoffBaseMs,
          backoffMaxMs,
          err instanceof TelegramApiError ? err.retryAfterSec : undefined,
        );
        await abortableSleep(delayMs, signal);
      }
    }
  }
}

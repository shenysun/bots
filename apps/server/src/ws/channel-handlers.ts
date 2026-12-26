import {
  ChannelsBindingsDeleteParamsSchema,
  ChannelsBindingsUpdateParamsSchema,
  ChannelsCreateParamsSchema,
  ChannelsDeleteParamsSchema,
  ChannelsListParamsSchema,
  ChannelsPairingCreateParamsSchema,
  ChannelsTestParamsSchema,
  ChannelsUpdateParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import { broadcastUserChannels } from '../channels/channel-broadcast.js';
import type { ChannelBridge } from '../channels/channel-bridge.js';
import type { ChannelManager } from '../channels/channel-manager.js';
import {
  TelegramApiError,
  type TelegramClient,
} from '../channels/telegram-client.js';
import {
  PairingCodeLimitExceededError,
  decryptChannelCredentials,
  encryptChannelCredentials,
  maskChannelCredential,
} from '../repositories/channel-types.js';
import type { BotsRepository } from '../repositories/types.js';
import {
  broadcastDigestSettingsIfChanged,
  type DigestRuntimeConfig,
} from '../routines/digest-wiring.js';
import type { WsConnectionRegistry } from './connection.js';

export interface ChannelHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly connectorEncryptionKey?: Buffer;
  readonly telegramClient?: TelegramClient;
  readonly channelManager?: ChannelManager;
  readonly channelBridge?: ChannelBridge;
  readonly digestRuntime?: DigestRuntimeConfig;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

function buildCredentialHint(
  botToken: string,
  botUsername?: string,
): string {
  if (botUsername && botUsername.trim().length > 0) {
    return `@${botUsername.trim()}`;
  }
  return maskChannelCredential(botToken);
}

function requireEncryptionKey(
  ctx: ChannelHandlerContext,
): Buffer | null {
  if (!ctx.connectorEncryptionKey) {
    ctx.reply.error(
      'INTERNAL_ERROR',
      'Channel credential encryption is not configured',
    );
    return null;
  }
  return ctx.connectorEncryptionKey;
}

export async function handleChannelsList(
  ctx: ChannelHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ChannelsListParamsSchema,
    'Invalid channels.list params',
  );
  if (params === null) {
    return;
  }
  const channels = await ctx.repository.channels.listChannelsByUserId(
    ctx.conn.userId,
  );
  ctx.reply.ok({ channels });
}

async function validateAndEncryptBotToken(
  ctx: ChannelHandlerContext,
  botToken: string,
): Promise<{ encryptedCredentials: string; credentialHint: string } | null> {
  const encryptionKey = requireEncryptionKey(ctx);
  if (!encryptionKey) return null;
  if (!ctx.telegramClient) {
    ctx.reply.error('INTERNAL_ERROR', 'Telegram client is not available');
    return null;
  }
  let botInfo;
  try {
    botInfo = await ctx.telegramClient.getMe(botToken);
  } catch (err) {
    const code: ErrorCode =
      err instanceof TelegramApiError && err.isUnauthorized
        ? 'VALIDATION_ERROR'
        : 'INTERNAL_ERROR';
    ctx.reply.error(
      code,
      err instanceof Error ? err.message : 'Failed to validate Telegram bot token',
    );
    return null;
  }
  return {
    encryptedCredentials: encryptChannelCredentials({ botToken }, encryptionKey),
    credentialHint: buildCredentialHint(botToken, botInfo.username),
  };
}

export async function handleChannelsCreate(
  ctx: ChannelHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ChannelsCreateParamsSchema,
    'Invalid channels.create params',
  );
  if (!params) {
    return;
  }
  const validated = await validateAndEncryptBotToken(ctx, params.botToken);
  if (!validated) return;

  const created = await ctx.repository.channels.createChannel({
    userId: ctx.conn.userId,
    provider: params.provider,
    name: params.name,
    encryptedCredentials: validated.encryptedCredentials,
    credentialHint: validated.credentialHint,
    enabled: params.enabled ?? true,
  });
  await broadcastUserChannels(ctx.repository, ctx.registry, ctx.conn.userId);
  if (created.enabled && ctx.channelManager) {
    await ctx.channelManager.syncChannel(created.id);
  }
  ctx.reply.ok({ channel: created });
}

export async function handleChannelsUpdate(
  ctx: ChannelHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ChannelsUpdateParamsSchema,
    'Invalid channels.update params',
  );
  if (!params) {
    return;
  }
  const existing = await ctx.repository.channels.findChannelByIdForUser(
    params.channelId,
    ctx.conn.userId,
  );
  if (!existing) {
    ctx.reply.error('NOT_FOUND', 'Channel not found');
    return;
  }

  let encryptedCredentials: string | undefined;
  let credentialHint: string | undefined;
  if (params.botToken !== undefined) {
    const validated = await validateAndEncryptBotToken(ctx, params.botToken);
    if (!validated) return;
    encryptedCredentials = validated.encryptedCredentials;
    credentialHint = validated.credentialHint;
  }

  const updated = await ctx.repository.channels.updateChannel(
    params.channelId,
    ctx.conn.userId,
    {
      ...(params.name !== undefined ? { name: params.name } : {}),
      ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
      ...(encryptedCredentials !== undefined ? { encryptedCredentials } : {}),
      ...(credentialHint !== undefined ? { credentialHint } : {}),
    },
  );
  if (!updated) {
    ctx.reply.error('NOT_FOUND', 'Channel not found');
    return;
  }
  await broadcastUserChannels(ctx.repository, ctx.registry, ctx.conn.userId);
  if (
    ctx.channelManager &&
    (params.enabled !== undefined || params.botToken !== undefined)
  ) {
    await ctx.channelManager.syncChannel(updated.id);
  }
  ctx.reply.ok({ channel: updated });
}

export async function handleChannelsDelete(
  ctx: ChannelHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ChannelsDeleteParamsSchema,
    'Invalid channels.delete params',
  );
  if (!params) {
    return;
  }
  const existing = await ctx.repository.channels.findChannelByIdForUser(
    params.channelId,
    ctx.conn.userId,
  );
  if (!existing) {
    ctx.reply.error('NOT_FOUND', 'Channel not found');
    return;
  }
  const bindings = await ctx.repository.channels.listBindingsByChannelId(
    existing.id,
  );
  const botToken =
    bindings.length > 0 && ctx.connectorEncryptionKey
      ? decryptChannelCredentials(
          existing.encryptedCredentials,
          ctx.connectorEncryptionKey,
        )?.botToken
      : undefined;
  if (ctx.channelManager) {
    await ctx.channelManager.stopChannel(existing.id);
  }
  const beforeDigest = await ctx.repository.digest.getByUserId(ctx.conn.userId);
  const deleted = await ctx.repository.channels.deleteChannel(
    existing.id,
    ctx.conn.userId,
  );
  if (!deleted) {
    ctx.reply.error('NOT_FOUND', 'Channel not found');
    return;
  }
  if (bindings.length > 0) {
    await ctx.channelBridge
      ?.getApprovalHook()
      ?.onBindingsRemoved?.(bindings, botToken ? { botToken } : undefined);
  }
  await broadcastUserChannels(ctx.repository, ctx.registry, ctx.conn.userId);
  await broadcastDigestSettingsIfChanged(
    {
      repository: ctx.repository,
      registry: ctx.registry,
      schedulerEnabled: ctx.digestRuntime?.schedulerEnabled,
    },
    ctx.conn.userId,
    beforeDigest,
  );
  ctx.reply.ok({ deleted: true as const, channelId: existing.id });
}

export async function handleChannelsTest(
  ctx: ChannelHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ChannelsTestParamsSchema,
    'Invalid channels.test params',
  );
  if (!params) {
    return;
  }
  if (!ctx.telegramClient) {
    ctx.reply.error('INTERNAL_ERROR', 'Telegram client is not available');
    return;
  }

  let token = params.botToken;
  if (!token && params.channelId) {
    const encryptionKey = requireEncryptionKey(ctx);
    if (!encryptionKey) return;
    const record = await ctx.repository.channels.findChannelByIdForUser(
      params.channelId,
      ctx.conn.userId,
    );
    if (!record) {
      ctx.reply.error('NOT_FOUND', 'Channel not found');
      return;
    }
    const creds = decryptChannelCredentials(
      record.encryptedCredentials,
      encryptionKey,
    );
    if (!creds?.botToken) {
      ctx.reply.ok({
        ok: false,
        error: 'Stored credentials could not be decrypted',
      });
      return;
    }
    token = creds.botToken;
  }
  if (!token) {
    ctx.reply.error('VALIDATION_ERROR', 'Either channelId or botToken is required');
    return;
  }

  try {
    const me = await ctx.telegramClient.getMe(token);
    ctx.reply.ok({
      ok: true,
      ...(me.username ? { botUsername: me.username } : {}),
      botDisplayName: me.firstName,
    });
  } catch (err) {
    ctx.reply.ok({
      ok: false,
      error: err instanceof Error ? err.message : 'Telegram connection failed',
    });
  }
}

export async function handleChannelsPairingCreate(
  ctx: ChannelHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ChannelsPairingCreateParamsSchema,
    'Invalid channels.pairing.create params',
  );
  if (!params) {
    return;
  }
  const channel = await ctx.repository.channels.findChannelByIdForUser(
    params.channelId,
    ctx.conn.userId,
  );
  if (!channel) {
    ctx.reply.error('NOT_FOUND', 'Channel not found');
    return;
  }
  const targetExists =
    params.targetType === 'bot'
      ? (await ctx.repository.findBotByIdForUser(
          params.targetId,
          ctx.conn.userId,
        )) !== null
      : (await ctx.repository.findGroupByIdForUser(
          params.targetId,
          ctx.conn.userId,
        )) !== null;
  if (!targetExists) {
    ctx.reply.error('NOT_FOUND', 'Target Bot or Group not found');
    return;
  }

  try {
    const pairing = await ctx.repository.channels.createPairingCode({
      userId: ctx.conn.userId,
      channelId: channel.id,
      targetType: params.targetType,
      targetId: params.targetId,
      notifyProactive: params.notifyProactive,
      inboundOnly: params.inboundOnly,
    });
    ctx.reply.ok({ pairing });
  } catch (err) {
    if (err instanceof PairingCodeLimitExceededError) {
      ctx.reply.error('CONFLICT', err.message);
      return;
    }
    throw err;
  }
}

export async function handleChannelsBindingsUpdate(
  ctx: ChannelHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ChannelsBindingsUpdateParamsSchema,
    'Invalid channels.bindings.update params',
  );
  if (!params) {
    return;
  }
  if (typeof params.preferredMachineId === 'string') {
    const host = await ctx.repository.findDesktopHost(
      ctx.conn.userId,
      params.preferredMachineId,
    );
    if (!host) {
      ctx.reply.error('NOT_FOUND', 'Desktop host not found');
      return;
    }
  }
  const binding = await ctx.repository.channels.updateBinding(
    params.bindingId,
    ctx.conn.userId,
    {
      ...(params.notifyProactive !== undefined
        ? { notifyProactive: params.notifyProactive }
        : {}),
      ...(params.inboundOnly !== undefined
        ? { inboundOnly: params.inboundOnly }
        : {}),
      ...(params.preferredMachineId !== undefined
        ? { preferredMachineId: params.preferredMachineId }
        : {}),
    },
  );
  if (!binding) {
    ctx.reply.error('NOT_FOUND', 'Channel binding not found');
    return;
  }
  await broadcastUserChannels(ctx.repository, ctx.registry, ctx.conn.userId);
  ctx.reply.ok({ binding });
}

export async function handleChannelsBindingsDelete(
  ctx: ChannelHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ChannelsBindingsDeleteParamsSchema,
    'Invalid channels.bindings.delete params',
  );
  if (!params) {
    return;
  }
  const beforeDigest = await ctx.repository.digest.getByUserId(ctx.conn.userId);
  const deleted = await ctx.repository.channels.deleteBinding(
    params.bindingId,
    ctx.conn.userId,
  );
  if (!deleted) {
    ctx.reply.error('NOT_FOUND', 'Channel binding not found');
    return;
  }
  await ctx.channelBridge?.getApprovalHook()?.onBindingsRemoved?.([deleted]);
  await broadcastUserChannels(ctx.repository, ctx.registry, ctx.conn.userId);
  await broadcastDigestSettingsIfChanged(
    {
      repository: ctx.repository,
      registry: ctx.registry,
      schedulerEnabled: ctx.digestRuntime?.schedulerEnabled,
    },
    ctx.conn.userId,
    beforeDigest,
  );
  ctx.reply.ok({ deleted: true as const, bindingId: deleted.id });
}

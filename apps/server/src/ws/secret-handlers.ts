import {
  BotsSetSecretsParamsSchema,
  SecretsCreateParamsSchema,
  SecretsDeleteParamsSchema,
  SecretsListParamsSchema,
  SecretsUpdateParamsSchema,
  sanitizeExecutionSecretDescription,
  type BotDto,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { SessionOrchestrator } from '../orchestrator/session-orchestrator.js';
import {
  DuplicateSecretNameError,
  SecretNotFoundError,
  type BotsRepository,
} from '../repositories/types.js';
import { encryptSecretValue } from '../secrets/crypto.js';
import type { ActiveConnection, WsConnectionRegistry } from './connection.js';

export interface SecretHandlerContext {
  readonly conn: ActiveConnection;
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly orchestrator?: SessionOrchestrator;
  readonly secretEncryptionKey?: Buffer;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(
      schema: S,
      message: string,
    ): S['_output'] | null;
  };
}

async function releaseAffectedBotLeases(
  ctx: SecretHandlerContext,
  botIds: readonly string[],
): Promise<void> {
  if (botIds.length === 0 || !ctx.orchestrator) return;
  await Promise.all(
    botIds.map((botId) => ctx.orchestrator!.releaseLeasesForBot(botId)),
  );
}

async function broadcastSecretsUpdated(
  ctx: SecretHandlerContext,
): Promise<void> {
  const secrets = await ctx.repository.listSecretsByUserId(ctx.conn.userId);
  ctx.registry.broadcastToUser(ctx.conn.userId, 'secrets.updated', { secrets });
}

export async function handleSecretsList(
  ctx: SecretHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    SecretsListParamsSchema,
    'Invalid secrets.list params',
  );
  if (params === null) return;
  const secrets = await ctx.repository.listSecretsByUserId(ctx.conn.userId);
  ctx.reply.ok({ secrets });
}

export async function handleSecretsCreate(
  ctx: SecretHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    SecretsCreateParamsSchema,
    'Invalid secrets.create params',
  );
  if (!params) return;

  if (!ctx.secretEncryptionKey) {
    ctx.reply.error('INTERNAL_ERROR', 'Execution secret encryption is not configured');
    return;
  }

  const encryptedValue = encryptSecretValue(
    params.value,
    ctx.secretEncryptionKey,
  );
  const description = sanitizeExecutionSecretDescription(
    params.description ?? '',
  );

  try {
    const secret = await ctx.repository.createSecret({
      userId: ctx.conn.userId,
      name: params.name,
      description,
      encryptedValue,
      targetScope: params.targetScope ?? 'both',
    });
    await broadcastSecretsUpdated(ctx);
    ctx.reply.ok({ secret });
  } catch (err) {
    if (err instanceof DuplicateSecretNameError) {
      ctx.reply.error('CONFLICT', err.message);
      return;
    }
    throw err;
  }
}

export async function handleSecretsUpdate(
  ctx: SecretHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    SecretsUpdateParamsSchema,
    'Invalid secrets.update params',
  );
  if (!params) return;

  if (params.value !== undefined && !ctx.secretEncryptionKey) {
    ctx.reply.error('INTERNAL_ERROR', 'Execution secret encryption is not configured');
    return;
  }

  const encryptedValue =
    params.value !== undefined && ctx.secretEncryptionKey
      ? encryptSecretValue(params.value, ctx.secretEncryptionKey)
      : undefined;
  const description =
    params.description !== undefined
      ? sanitizeExecutionSecretDescription(params.description)
      : undefined;

  try {
    const secret = await ctx.repository.updateSecret(
      params.secretId,
      ctx.conn.userId,
      {
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(encryptedValue !== undefined ? { encryptedValue } : {}),
        ...(params.targetScope !== undefined
          ? { targetScope: params.targetScope }
          : {}),
      },
    );
    if (!secret) {
      ctx.reply.error('NOT_FOUND', 'Execution secret not found');
      return;
    }

    const affectedBotIds = await ctx.repository.listBotIdsBySecretId(
      ctx.conn.userId,
      secret.id,
    );
    await releaseAffectedBotLeases(ctx, affectedBotIds);
    await broadcastSecretsUpdated(ctx);
    ctx.reply.ok({ secret });
  } catch (err) {
    if (err instanceof DuplicateSecretNameError) {
      ctx.reply.error('CONFLICT', err.message);
      return;
    }
    throw err;
  }
}

export async function handleSecretsDelete(
  ctx: SecretHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    SecretsDeleteParamsSchema,
    'Invalid secrets.delete params',
  );
  if (!params) return;

  const { deleted, affectedBotIds } = await ctx.repository.deleteSecret(
    params.secretId,
    ctx.conn.userId,
  );
  if (!deleted) {
    ctx.reply.error('NOT_FOUND', 'Execution secret not found');
    return;
  }

  await releaseAffectedBotLeases(ctx, affectedBotIds);
  await broadcastSecretsUpdated(ctx);
  const bots = await ctx.repository.listBotsByUserId(ctx.conn.userId);
  ctx.registry.broadcastToUser(ctx.conn.userId, 'bots.updated', { bots });
  ctx.reply.ok({ deleted: true as const, secretId: params.secretId });
}

export async function handleBotsSetSecrets(
  ctx: SecretHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    BotsSetSecretsParamsSchema,
    'Invalid bots.setSecrets params',
  );
  if (!params) return;

  let bot: BotDto | null;
  try {
    bot = await ctx.repository.setBotSecrets(
      params.botId,
      ctx.conn.userId,
      params.secretIds,
    );
  } catch (err) {
    if (err instanceof SecretNotFoundError) {
      ctx.reply.error('NOT_FOUND', err.message);
      return;
    }
    throw err;
  }
  if (!bot) {
    ctx.reply.error('NOT_FOUND', 'Bot not found');
    return;
  }

  await ctx.orchestrator?.releaseLeasesForBot(bot.id);
  const bots = await ctx.repository.listBotsByUserId(ctx.conn.userId);
  ctx.registry.broadcastToUser(ctx.conn.userId, 'bots.updated', { bots });
  ctx.reply.ok({ bot });
}

export const secretRequestHandlers = {
  'secrets.list': (_req: unknown, ctx: SecretHandlerContext) =>
    handleSecretsList(ctx),
  'secrets.create': (_req: unknown, ctx: SecretHandlerContext) =>
    handleSecretsCreate(ctx),
  'secrets.update': (_req: unknown, ctx: SecretHandlerContext) =>
    handleSecretsUpdate(ctx),
  'secrets.delete': (_req: unknown, ctx: SecretHandlerContext) =>
    handleSecretsDelete(ctx),
  'bots.setSecrets': (_req: unknown, ctx: SecretHandlerContext) =>
    handleBotsSetSecrets(ctx),
};

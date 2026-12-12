import {
  BotsSetConnectorsParamsSchema,
  ConnectorsCreateParamsSchema,
  ConnectorsDeleteParamsSchema,
  ConnectorsTestParamsSchema,
  ConnectorsUpdateParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import {
  decryptConnectorHeaders,
  encryptConnectorHeaders,
} from '../connectors/crypto.js';
import { probeMcpConnector } from '../connectors/probe.js';
import {
  ConnectorValidationError,
  deriveConnectorSlug,
  validateConnectorUrl,
} from '../connectors/validation.js';
import {
  DuplicateConnectorSlugError,
  type BotsRepository,
} from '../repositories/types.js';
import { type ActiveConnection, type WsConnectionRegistry } from './connection.js';

export interface ConnectorHandlerContext {
  readonly conn: ActiveConnection;
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly connectorEncryptionKey?: Buffer;
  readonly allowInsecureLocalhost?: boolean;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

async function broadcastConnectorsUpdated(
  ctx: ConnectorHandlerContext,
): Promise<void> {
  const connectors = await ctx.repository.listConnectorsByUserId(
    ctx.conn.userId,
  );
  ctx.registry.broadcastToUser(ctx.conn.userId, 'connectors.updated', {
    connectors,
  });
}

export async function handleConnectorsList(
  ctx: ConnectorHandlerContext,
): Promise<void> {
  const connectors = await ctx.repository.listConnectorsByUserId(
    ctx.conn.userId,
  );
  ctx.reply.ok({ connectors });
}

export async function handleConnectorsCreate(
  ctx: ConnectorHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ConnectorsCreateParamsSchema,
    'Invalid connectors.create params',
  );
  if (!params) return;

  if (!ctx.connectorEncryptionKey) {
    ctx.reply.error('INTERNAL_ERROR', 'Connector encryption is not configured');
    return;
  }

  let validatedUrl: string;
  let slug: string;
  try {
    validatedUrl = validateConnectorUrl(
      params.url,
      ctx.allowInsecureLocalhost ?? false,
    );
    slug = deriveConnectorSlug(params.name, params.slug);
  } catch (err) {
    if (err instanceof ConnectorValidationError) {
      ctx.reply.error('VALIDATION_ERROR', err.message);
      return;
    }
    throw err;
  }

  const encrypted = encryptConnectorHeaders(
    params.headers ?? {},
    ctx.connectorEncryptionKey,
  );

  try {
    const connector = await ctx.repository.createConnector({
      userId: ctx.conn.userId,
      name: params.name,
      slug,
      transport: params.transport,
      url: validatedUrl,
      encryptedHeaders: encrypted.ciphertext,
      headerKeys: encrypted.headerKeys,
      approvalMode: params.approvalMode ?? 'write_only',
      enabled: params.enabled ?? true,
    });
    if (params.mountBotId) {
      const bot = await ctx.repository.findBotByIdForUser(
        params.mountBotId,
        ctx.conn.userId,
      );
      if (bot) {
        const nextIds = Array.from(
          new Set([...(bot.connectorIds ?? []), connector.id]),
        );
        const updatedBot = await ctx.repository.setBotConnectors(
          bot.id,
          ctx.conn.userId,
          nextIds,
        );
        if (updatedBot) {
          ctx.registry.broadcastToUser(ctx.conn.userId, 'bots.updated', {
            bots: [updatedBot],
          });
        }
      }
    }
    await broadcastConnectorsUpdated(ctx);
    ctx.reply.ok({ connector });
  } catch (err) {
    if (err instanceof DuplicateConnectorSlugError) {
      ctx.reply.error('CONFLICT', err.message);
      return;
    }
    throw err;
  }
}

export async function handleConnectorsUpdate(
  ctx: ConnectorHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ConnectorsUpdateParamsSchema,
    'Invalid connectors.update params',
  );
  if (!params) return;

  if (params.headers && !ctx.connectorEncryptionKey) {
    ctx.reply.error('INTERNAL_ERROR', 'Connector encryption is not configured');
    return;
  }

  let validatedUrl: string | undefined;
  if (params.url !== undefined) {
    try {
      validatedUrl = validateConnectorUrl(
        params.url,
        ctx.allowInsecureLocalhost ?? false,
      );
    } catch (err) {
      if (err instanceof ConnectorValidationError) {
        ctx.reply.error('VALIDATION_ERROR', err.message);
        return;
      }
      throw err;
    }
  }

  const encrypted =
    params.headers !== undefined && ctx.connectorEncryptionKey
      ? encryptConnectorHeaders(params.headers, ctx.connectorEncryptionKey)
      : undefined;

  const connector = await ctx.repository.updateConnector(
    params.connectorId,
    ctx.conn.userId,
    {
      ...(params.name !== undefined ? { name: params.name } : {}),
      ...(params.transport !== undefined
        ? { transport: params.transport }
        : {}),
      ...(validatedUrl !== undefined ? { url: validatedUrl } : {}),
      ...(encrypted !== undefined
        ? {
            encryptedHeaders: encrypted.ciphertext,
            headerKeys: encrypted.headerKeys,
          }
        : {}),
      ...(params.approvalMode !== undefined
        ? { approvalMode: params.approvalMode }
        : {}),
      ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
    },
  );
  if (!connector) {
    ctx.reply.error('NOT_FOUND', 'Connector not found');
    return;
  }

  await broadcastConnectorsUpdated(ctx);
  ctx.reply.ok({ connector });
}

export async function handleConnectorsDelete(
  ctx: ConnectorHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ConnectorsDeleteParamsSchema,
    'Invalid connectors.delete params',
  );
  if (!params) return;

  const deleted = await ctx.repository.deleteConnector(
    params.connectorId,
    ctx.conn.userId,
  );
  if (!deleted) {
    ctx.reply.error('NOT_FOUND', 'Connector not found');
    return;
  }

  await broadcastConnectorsUpdated(ctx);
  const bots = await ctx.repository.listBotsByUserId(ctx.conn.userId);
  ctx.registry.broadcastToUser(ctx.conn.userId, 'bots.updated', { bots });
  ctx.reply.ok({ deleted: true as const, connectorId: params.connectorId });
}

export async function handleBotsSetConnectors(
  ctx: ConnectorHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    BotsSetConnectorsParamsSchema,
    'Invalid bots.setConnectors params',
  );
  if (!params) return;

  const bot = await ctx.repository.setBotConnectors(
    params.botId,
    ctx.conn.userId,
    params.connectorIds,
  );
  if (!bot) {
    ctx.reply.error('NOT_FOUND', 'Bot not found');
    return;
  }

  ctx.registry.broadcastToUser(ctx.conn.userId, 'bots.updated', { bots: [bot] });
  ctx.reply.ok({ bot });
}

export async function handleConnectorsTest(
  ctx: ConnectorHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ConnectorsTestParamsSchema,
    'Invalid connectors.test params',
  );
  if (!params) return;

  if ('connectorId' in params) {
    if (!ctx.connectorEncryptionKey) {
      ctx.reply.error('INTERNAL_ERROR', 'Connector encryption is not configured');
      return;
    }
    const records = await ctx.repository.listConnectorRecordsByIds(
      ctx.conn.userId,
      [params.connectorId],
    );
    const record = records[0];
    if (!record) {
      ctx.reply.error('NOT_FOUND', 'Connector not found');
      return;
    }
    const headers = decryptConnectorHeaders(
      record.encryptedHeaders,
      ctx.connectorEncryptionKey,
    );
    const result = await probeMcpConnector({
      transport: record.transport,
      url: record.url,
      headers,
    });
    ctx.reply.ok(result);
    return;
  }

  let validatedUrl: string;
  try {
    validatedUrl = validateConnectorUrl(
      params.url,
      ctx.allowInsecureLocalhost ?? false,
    );
  } catch (err) {
    if (err instanceof ConnectorValidationError) {
      ctx.reply.error('VALIDATION_ERROR', err.message);
      return;
    }
    throw err;
  }

  const result = await probeMcpConnector({
    transport: params.transport,
    url: validatedUrl,
    headers: params.headers,
  });
  ctx.reply.ok(result);
}

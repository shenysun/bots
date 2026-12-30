import {
  BotsSetConnectorsParamsSchema,
  ConnectorsCreateParamsSchema,
  ConnectorsDeleteParamsSchema,
  ConnectorsOAuthRevokeParamsSchema,
  ConnectorsOAuthStartParamsSchema,
  ConnectorsTestParamsSchema,
  ConnectorsUpdateParamsSchema,
  type BotDto,
  type ErrorCode,
  type McpDiscoveredTool,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import {
  decryptConnectorHeaders,
  encryptConnectorHeaders,
} from '../connectors/crypto.js';
import {
  ConnectorOAuthError,
  type ConnectorOAuthService,
} from '../connectors/oauth-service.js';
import {
  probeMcpConnector,
  probeSavedConnector,
  recordConnectorToolHints,
} from '../connectors/probe.js';
import {
  ConnectorValidationError,
  deriveConnectorSlug,
  validateConnectorUrl,
} from '../connectors/validation.js';
import {
  ConnectorNotFoundError,
  DuplicateConnectorSlugError,
  type BotsRepository,
} from '../repositories/types.js';
import type { SessionOrchestrator } from '../orchestrator/session-orchestrator.js';
import { type ActiveConnection, type WsConnectionRegistry } from './connection.js';

export interface ConnectorHandlerContext {
  readonly conn: ActiveConnection;
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly orchestrator?: SessionOrchestrator;
  readonly connectorEncryptionKey?: Buffer;
  readonly connectorOAuthService?: ConnectorOAuthService;
  readonly allowInsecureLocalhost?: boolean;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

async function releaseAffectedBotLeases(
  ctx: ConnectorHandlerContext,
  botIds: readonly string[],
): Promise<void> {
  if (botIds.length === 0 || !ctx.orchestrator) return;
  await Promise.all(
    botIds.map((botId) => ctx.orchestrator!.releaseLeasesForBot(botId)),
  );
}

async function releaseConnectorBotLeases(
  ctx: ConnectorHandlerContext,
  connectorId: string,
): Promise<void> {
  if (!ctx.orchestrator) return;
  const affectedBotIds = await ctx.repository.listBotIdsByConnectorId(
    ctx.conn.userId,
    connectorId,
  );
  await releaseAffectedBotLeases(ctx, affectedBotIds);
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
  const oauthProvidersConfigured =
    ctx.connectorOAuthService?.getConfiguredOAuthProviders() ?? [];
  ctx.reply.ok({ connectors, oauthProvidersConfigured });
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

  let authType: 'headers' | 'oauth2' = 'headers';
  let oauthStatus: 'none' | 'pending' = 'none';
  if (encrypted.headerKeys.length === 0 && ctx.connectorOAuthService) {
    const detected = await ctx.connectorOAuthService.detectAuthType(validatedUrl);
    if (detected === 'oauth2') {
      authType = 'oauth2';
      oauthStatus = 'pending';
    }
  }

  let resolvedTransport = params.transport;
  let initialProbeTools: readonly McpDiscoveredTool[] | undefined;
  if (!resolvedTransport) {
    if (authType === 'oauth2') {
      resolvedTransport = 'http';
    } else {
      const probeRes = await probeMcpConnector({
        url: validatedUrl,
        headers: params.headers,
        timeoutMs: 3_000,
      });
      resolvedTransport =
        probeRes.ok && probeRes.transport ? probeRes.transport : 'http';
      if (probeRes.ok) {
        initialProbeTools = probeRes.tools;
      }
    }
  }

  try {
    const connector = await ctx.repository.createConnector({
      userId: ctx.conn.userId,
      name: params.name,
      slug,
      transport: resolvedTransport,
      url: validatedUrl,
      authType,
      oauthStatus,
      encryptedHeaders: encrypted.ciphertext,
      headerKeys: encrypted.headerKeys,
      approvalMode: params.approvalMode ?? 'write_only',
      enabled: params.enabled ?? true,
    });
    if (initialProbeTools) {
      recordConnectorToolHints(connector, initialProbeTools);
    }
    if (params.mountBotId) {
      const updatedBot = await ctx.repository.attachConnectorToBot(
        params.mountBotId,
        ctx.conn.userId,
        connector.id,
      );
      if (updatedBot) {
        await ctx.orchestrator?.releaseLeasesForBot(updatedBot.id);
        const bots = await ctx.repository.listBotsByUserId(ctx.conn.userId);
        ctx.registry.broadcastToUser(ctx.conn.userId, 'bots.updated', {
          bots,
        });
      }
    }
    await broadcastConnectorsUpdated(ctx);
    ctx.reply.ok({ connector });
    if (
      params.mountBotId &&
      (connector.authType !== 'oauth2' || connector.oauthStatus === 'connected')
    ) {
      void ctx.orchestrator?.triggerConnectorSetupContinuation({
        userId: ctx.conn.userId,
        sessionId: params.sessionId ?? params.mountBotId,
        botId: params.mountBotId,
        connectorName: connector.name,
      });
    }
  } catch (err) {
    if (err instanceof DuplicateConnectorSlugError) {
      ctx.reply.error('CONFLICT', err.message);
      return;
    }
    if (err instanceof ConnectorNotFoundError) {
      ctx.reply.error('NOT_FOUND', err.message);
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

  let resolvedTransport = params.transport;
  let probedTools: readonly McpDiscoveredTool[] | undefined;
  if (validatedUrl !== undefined && resolvedTransport === undefined) {
    const existing = (
      await ctx.repository.listConnectorRecordsByIds(ctx.conn.userId, [
        params.connectorId,
      ])
    )[0];
    if (!existing) {
      ctx.reply.error('NOT_FOUND', 'Connector not found');
      return;
    }
    if (existing.authType !== 'oauth2') {
      const probeHeaders =
        params.headers ??
        (existing.encryptedHeaders && ctx.connectorEncryptionKey
          ? decryptConnectorHeaders(
              existing.encryptedHeaders,
              ctx.connectorEncryptionKey,
            )
          : undefined);
      const probeRes = await probeMcpConnector({
        url: validatedUrl,
        headers: probeHeaders,
        timeoutMs: 3_000,
      });
      if (probeRes.ok) {
        if (probeRes.transport) {
          resolvedTransport = probeRes.transport;
        }
        probedTools = probeRes.tools;
      }
    }
  }

  const connector = await ctx.repository.updateConnector(
    params.connectorId,
    ctx.conn.userId,
    {
      ...(params.name !== undefined ? { name: params.name } : {}),
      ...(resolvedTransport !== undefined
        ? { transport: resolvedTransport }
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
  if (probedTools) {
    recordConnectorToolHints(connector, probedTools);
  }

  await releaseConnectorBotLeases(ctx, connector.id);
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

  const { deleted, affectedBotIds } = await ctx.repository.deleteConnector(
    params.connectorId,
    ctx.conn.userId,
  );
  if (!deleted) {
    ctx.reply.error('NOT_FOUND', 'Connector not found');
    return;
  }

  await releaseAffectedBotLeases(ctx, affectedBotIds);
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

  let bot: BotDto | null;
  try {
    bot = await ctx.repository.setBotConnectors(
      params.botId,
      ctx.conn.userId,
      params.connectorIds,
    );
  } catch (err) {
    if (err instanceof ConnectorNotFoundError) {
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
    const { result, transportUpdated } = await probeSavedConnector({
      record,
      userId: ctx.conn.userId,
      repository: ctx.repository,
      connectorEncryptionKey: ctx.connectorEncryptionKey,
      connectorOAuthService: ctx.connectorOAuthService,
      oauthFallbackError: 'OAuth 授权无效，请先重新授权。',
    });
    if (transportUpdated) {
      await releaseConnectorBotLeases(ctx, record.id);
      await broadcastConnectorsUpdated(ctx);
    }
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

export async function handleConnectorsOAuthStart(
  ctx: ConnectorHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ConnectorsOAuthStartParamsSchema,
    'Invalid connectors.oauth.start params',
  );
  if (!params) return;

  if (!ctx.connectorOAuthService) {
    ctx.reply.error('INTERNAL_ERROR', 'Connector OAuth service is not configured');
    return;
  }

  let connectorId: string;
  if ('connectorId' in params) {
    connectorId = params.connectorId;
  } else {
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

    const existingList = await ctx.repository.listConnectorsByUserId(
      ctx.conn.userId,
    );
    const existing = existingList.find((c) => c.slug === slug);
    if (existing) {
      await ctx.repository.updateConnector(existing.id, ctx.conn.userId, {
        name: params.name,
        ...(params.transport !== undefined
          ? { transport: params.transport }
          : {}),
        url: validatedUrl,
        authType: 'oauth2',
        ...(params.approvalMode !== undefined
          ? { approvalMode: params.approvalMode }
          : {}),
      });
      await releaseConnectorBotLeases(ctx, existing.id);
      connectorId = existing.id;
    } else {
      const created = await ctx.repository.createConnector({
        userId: ctx.conn.userId,
        name: params.name,
        slug,
        transport: params.transport ?? 'http',
        url: validatedUrl,
        authType: 'oauth2',
        oauthStatus: 'pending',
        encryptedHeaders: '',
        headerKeys: [],
        approvalMode: params.approvalMode ?? 'write_only',
        enabled: true,
      });
      connectorId = created.id;
    }
  }

  const records = await ctx.repository.listConnectorRecordsByIds(
    ctx.conn.userId,
    [connectorId],
  );
  const record = records[0];
  if (!record) {
    ctx.reply.error('NOT_FOUND', 'Connector not found');
    return;
  }

  try {
    const originSessionId = params.sessionId ?? params.mountBotId;
    const userMessageSeq = originSessionId
      ? ctx.orchestrator?.resolveSetupUserMessageSeq(
          ctx.conn.userId,
          originSessionId,
        )
      : undefined;
    const result = await ctx.connectorOAuthService.startAuthorizationFlow({
      userId: ctx.conn.userId,
      connector: record,
      mountBotId: params.mountBotId,
      sessionId: originSessionId,
      userMessageSeq,
      clientOrigin: params.clientOrigin,
      scope: params.scope,
      clientId: params.clientId,
      clientSecret: params.clientSecret,
    });
    ctx.reply.ok(result);
  } catch (err) {
    if (err instanceof ConnectorOAuthError) {
      if (
        err.code === 'OAUTH_CLIENT_NOT_CONFIGURED' ||
        err.code === 'DCR_UNSUPPORTED'
      ) {
        ctx.reply.error(err.code, err.message);
        return;
      }
      ctx.reply.error('VALIDATION_ERROR', err.message);
      return;
    }
    if (err instanceof ConnectorValidationError) {
      ctx.reply.error('VALIDATION_ERROR', err.message);
      return;
    }
    throw err;
  }
}

export async function handleConnectorsOAuthRevoke(
  ctx: ConnectorHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ConnectorsOAuthRevokeParamsSchema,
    'Invalid connectors.oauth.revoke params',
  );
  if (!params) return;

  if (!ctx.connectorOAuthService) {
    ctx.reply.error('INTERNAL_ERROR', 'Connector OAuth service is not configured');
    return;
  }

  const connector = await ctx.connectorOAuthService.revokeAuthorization(
    ctx.conn.userId,
    params.connectorId,
  );
  if (!connector) {
    ctx.reply.error('NOT_FOUND', 'Connector not found');
    return;
  }
  ctx.reply.ok({ connector });
}

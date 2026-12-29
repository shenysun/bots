import type { HealthResponse, HealthStorageMode } from '@bots/protocol';
import type { FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import type { BotsServerContext, BuildServerOptions } from './app.js';
import { buildArtifactShareUrl } from './artifacts/share-token.js';
import { InMemoryBotsRepository } from './repositories/memory-repository.js';
import { registerArtifactShareRoutes } from './routes/artifact-shares.js';
import { registerAttachmentRoutes } from './routes/attachments.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerConnectorOAuthRoutes } from './routes/connector-oauth.js';
import { registerPortabilityRoutes } from './routes/portability.js';
import { registerRoutineWebhookRoutes } from './routes/routine-webhooks.js';
import { registerVoiceRoutes } from './routes/voice.js';
import type {
  DigestRuntimeConfig,
  RoutineRuntimeConfig,
} from './routines/index.js';
import { AnthropicHttpSkillDraftGenerator } from './skills/skill-drafter.js';
import { registerWsGateway } from './ws/gateway.js';

export async function registerPluginsAndRoutes(
  app: FastifyInstance,
  ctx: Omit<BotsServerContext, 'app'>,
  options: BuildServerOptions,
  routineRuntime: RoutineRuntimeConfig,
  digestRuntime: DigestRuntimeConfig,
): Promise<void> {
  const { env, repository } = options;
  await app.register(fastifyCookie);
  await app.register(fastifyMultipart, {
    limits: {
      files: 1,
      fileSize:
        Math.max(env.ATTACHMENT_MAX_IMAGE_BYTES, env.ATTACHMENT_MAX_FILE_BYTES) +
        1,
    },
  });
  await app.register(fastifyCors, {
    origin:
      env.CORS_ORIGIN ??
      ((origin, callback) => {
        callback(null, origin !== 'null');
      }),
    credentials: true,
  });
  const storageMode: HealthStorageMode =
    options.storageMode ??
    (repository instanceof InMemoryBotsRepository ? 'memory' : 'mysql');
  const buildCommit = options.buildCommit?.trim() || env.BOTS_BUILD_COMMIT;

  app.get('/healthz', async (): Promise<HealthResponse> => ({
    ok: true,
    service: 'bots-server',
    devLoginEnabled: env.ENABLE_DEV_LOGIN && env.NODE_ENV !== 'production',
    storageMode,
    ...(buildCommit ? { buildCommit } : {}),
  }));
  registerAuthRoutes(app, {
    env,
    repository,
    wsTicketStore: ctx.wsTicketStore,
    registry: ctx.registry,
    onSessionRevoked: async (sessionId, reason, userId) => {
      await ctx.browserLiveSessionManager.revokeByAuthSessionId(
        sessionId,
        reason,
      );
      if (userId) {
        ctx.handoffRegistry.clearAutoHandoffSuppressionsForUser(userId);
      }
      await options.onSessionRevoked?.(sessionId, reason);
    },
    pushService: ctx.pushService,
  });
  registerAttachmentRoutes(app, {
    env,
    repository,
    attachmentStorage: ctx.attachmentStorage,
    nowMs: options.attachmentNowMs,
  });
  registerVoiceRoutes(app, {
    env,
    repository,
    sttProvider: ctx.sttProvider,
    nowMs: options.voiceNowMs,
  });
  registerConnectorOAuthRoutes(app, ctx.connectorOAuthService);
  await registerRoutineWebhookRoutes(app, {
    repository,
    routineDispatcher: ctx.routineDispatcher,
    routineScheduler: ctx.routineScheduler,
  });
  await registerPortabilityRoutes(app, {
    env,
    repository,
    orchestrator: ctx.orchestrator,
    registry: ctx.registry,
    buildWebhookUrlForId: routineRuntime.buildWebhookUrlForId,
    nowMs: routineRuntime.nowMs,
  });
  registerArtifactShareRoutes(app, { repository });
  registerWsGateway(app, {
    repository,
    wsTicketStore: ctx.wsTicketStore,
    registry: ctx.registry,
    machineRegistry: ctx.machineRegistry,
    machineCallCoordinator: ctx.machineCallCoordinator,
    approvalCoordinator: ctx.approvalCoordinator,
    browserLiveSessionManager: ctx.browserLiveSessionManager,
    machineGatewayConfig: options.machineGatewayConfig,
    orchestrator: ctx.orchestrator,
    cloudSandboxManager: ctx.cloudSandboxManager,
    executionTargetRouter: ctx.executionTargetRouter,
    connectorEncryptionKey: ctx.connectorEncryptionKey,
    secretEncryptionKey: ctx.secretEncryptionKey,
    connectorOAuthService: ctx.connectorOAuthService,
    memoryProvider: ctx.memoryProvider,
    attachmentStorage: ctx.attachmentStorage,
    routineScheduler: ctx.routineScheduler,
    routineRuntime,
    digestRuntime,
    pushService: ctx.pushService,
    buildArtifactShareUrlForToken: (token: string) =>
      buildArtifactShareUrl(token, {
        publicBaseUrl: env.PUBLIC_BASE_URL,
        fallbackPort: env.PORT,
      }),
    telegramClient: ctx.telegramClient,
    channelBridge: ctx.channelBridge,
    channelManager: ctx.channelManager,
    skillDraftGenerator:
      options.skillDraftGenerator ??
      new AnthropicHttpSkillDraftGenerator({
        model: env.BOTS_LLM_MODEL,
        apiKey: env.ANTHROPIC_API_KEY,
        authToken: env.ANTHROPIC_AUTH_TOKEN,
        baseUrl: env.ANTHROPIC_BASE_URL,
      }),
    skillDraftTimeoutMs: options.skillDraftTimeoutMs,
    voiceSttEnabled: Boolean(ctx.sttProvider),
    modelTierStatuses: ctx.modelTierPreflight.clientStatus,
    allowInsecureLocalhost: env.NODE_ENV !== 'production',
  });
}

import type { ExecutionTargetStatus, HealthResponse, HealthStorageMode } from '@bots/protocol';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import { AttachmentCleanupSweeper } from './attachments/cleanup.js';
import { createAttachmentStorageFromEnv } from './attachments/factory.js';
import type { AttachmentStorage } from './attachments/types.js';
import { WsTicketStore } from './auth/ws-ticket-store.js';
import { ChannelApprovals } from './channels/channel-approvals.js';
import { ChannelBridge } from './channels/channel-bridge.js';
import { ChannelManager } from './channels/channel-manager.js';
import { TelegramClient } from './channels/telegram-client.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  resolveRunBudgetDefaultsFromEnv,
  type RunBudgetDefaults,
  type ServerEnv,
} from './config/env.js';
import { deriveConnectorEncryptionKey } from './connectors/crypto.js';
import { deriveSecretEncryptionKey } from './secrets/crypto.js';
import { ConnectorOAuthService, resolveGoogleWorkspaceOAuthClientFromEnv } from './connectors/oauth-service.js';
import { ApprovalCoordinator } from './execution/approval-coordinator.js';
import { BrowserLiveSessionManager, type HandoffLookup } from './execution/browser-live-session-manager.js';
import { CloudSandboxManager } from './execution/cloud-sandbox-manager.js';
import { E2bSandboxDriver } from './execution/e2b-driver.js';
import { ExecutionTargetRouter } from './execution/execution-target-router.js';
import { HandoffRegistry } from './execution/handoff-registry.js';
import { createHandoffTeardownWiring } from './execution/handoff-teardown.js';
import type { SandboxClock } from './execution/sandbox-idle-scheduler.js';
import type { SandboxDriver } from './execution/types.js';
import { createMemoryProviderFromEnv } from './memory/memory-prompt.js';
import type { MemoryProvider } from './memory/types.js';
import { ClaudeSdkInferenceRunner } from './orchestrator/claude-sdk-runner.js';
import { AnthropicHttpGroupResponderRouter, type GroupResponderRouter } from './orchestrator/group-router.js';
import { evaluateModelTierPreflightFromEnv, type ModelTierPreflight } from './orchestrator/model-tiers.js';
import type { LoopBreakerThresholds } from './orchestrator/run-budget-guard.js';
import { SessionOrchestrator } from './orchestrator/session-orchestrator.js';
import type { InferenceRunner } from './orchestrator/types.js';
import { InMemoryBotsRepository } from './repositories/memory-repository.js';
import { InMemoryPushSubscriptionStore } from './repositories/memory-push.js';
import { MysqlPushSubscriptionStore } from './repositories/mysql-push.js';
import { MySqlBotsRepository } from './repositories/mysql-repository.js';
import type { PushSubscriptionStore } from './repositories/push-types.js';
import type { BotsRepository } from './repositories/types.js';
import { notifyApprovalRequested, notifyRoutineTerminalAlert } from './push/alerts.js';
import { PushService, type PushSenderFn } from './push/index.js';
import type { ApprovalAlertNotice } from './orchestrator/run-turn.js';
import { buildArtifactShareUrl } from './artifacts/share-token.js';
import { registerArtifactShareRoutes } from './routes/artifact-shares.js';
import { registerAttachmentRoutes } from './routes/attachments.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerConnectorOAuthRoutes } from './routes/connector-oauth.js';
import { registerRoutineWebhookRoutes } from './routes/routine-webhooks.js';
import { registerVoiceRoutes } from './routes/voice.js';
import { createSttProviderFromEnv, type SttProvider } from './voice/stt-provider.js';
import { buildWebhookUrl, createDigestWiring, DigestScheduler, RoutineDispatcher, RoutineScheduler, type DigestRuntimeConfig, type RoutineRuntimeConfig } from './routines/index.js';
import { AnthropicHttpSkillDraftGenerator, type SkillDraftGenerator } from './skills/skill-drafter.js';
import { BotsSessionStore } from './transcript/session-store.js';
import { WsConnectionRegistry } from './ws/connection.js';
import { registerWsGateway } from './ws/gateway.js';
import { MachineCallCoordinator } from './ws/machine-call-coordinator.js';
import type { MachineGatewayConfig } from './ws/machine-gateway.js';
import { MachineRegistry } from './ws/machine-registry.js';

export interface BuildServerOptions {
  env: ServerEnv;
  repository: BotsRepository;
  storageMode?: HealthStorageMode;
  buildCommit?: string;
  wsTicketStore?: WsTicketStore;
  onSessionRevoked?: (sessionId: string, reason: string) => void | Promise<void>;
  registry?: WsConnectionRegistry;
  machineRegistry?: MachineRegistry;
  machineGatewayConfig?: MachineGatewayConfig;
  sessionStore?: BotsSessionStore;
  inferenceRunner?: InferenceRunner;
  sandboxDriver?: SandboxDriver;
  sandboxClock?: SandboxClock;
  sandboxIdleTimeoutMs?: number;
  approvalCoordinator?: ApprovalCoordinator;
  handoffRegistry?: HandoffRegistry;
  handoffLookup?: HandoffLookup;
  browserLiveSessionManager?: BrowserLiveSessionManager;
  groupResponderRouter?: GroupResponderRouter;
  groupRouterFetchFn?: typeof globalThis.fetch;
  skillDraftGenerator?: SkillDraftGenerator;
  skillDraftTimeoutMs?: number;
  connectorOAuthFetchFn?: FetchLike;
  memoryProvider?: MemoryProvider;
  attachmentStorage?: AttachmentStorage;
  attachmentNowMs?: () => number;
  sttProvider?: SttProvider;
  voiceNowMs?: () => number;
  routineNowMs?: () => number;
  routinePollIntervalMs?: number;
  routineRetryIntervalMs?: number;
  routineMaxRetryWindowMs?: number;
  pushService?: PushService;
  pushSubscriptionStore?: PushSubscriptionStore;
  pushSender?: PushSenderFn;
  channelFetchFn?: typeof globalThis.fetch;
  disableChannelStartup?: boolean;
  disableDigestStartup?: boolean;
  digestNowMs?: () => number;
  telegramPollTimeoutSec?: number;
  telegramBackoffBaseMs?: number;
  runBudgetDefaults?: Partial<RunBudgetDefaults>;
  loopThresholds?: LoopBreakerThresholds;
}

export interface BotsServerContext {
  app: FastifyInstance;
  registry: WsConnectionRegistry;
  machineRegistry: MachineRegistry;
  machineCallCoordinator: MachineCallCoordinator;
  approvalCoordinator: ApprovalCoordinator;
  handoffRegistry: HandoffRegistry;
  browserLiveSessionManager: BrowserLiveSessionManager;
  wsTicketStore: WsTicketStore;
  repository: BotsRepository;
  sessionStore: BotsSessionStore;
  modelTierPreflight: ModelTierPreflight;
  orchestrator: SessionOrchestrator;
  cloudSandboxManager: CloudSandboxManager;
  executionTargetRouter: ExecutionTargetRouter;
  connectorEncryptionKey: Buffer;
  secretEncryptionKey: Buffer;
  connectorOAuthService: ConnectorOAuthService;
  memoryProvider: MemoryProvider;
  attachmentStorage: AttachmentStorage;
  attachmentCleanupSweeper: AttachmentCleanupSweeper;
  sttProvider?: SttProvider;
  routineDispatcher: RoutineDispatcher;
  routineScheduler: RoutineScheduler;
  digestScheduler: DigestScheduler;
  pushService: PushService;
  telegramClient: TelegramClient;
  channelBridge: ChannelBridge;
  channelManager: ChannelManager;
}

function createExecutionInfra(
  options: BuildServerOptions,
  app: FastifyInstance,
  registry: WsConnectionRegistry,
  machineRegistry: MachineRegistry,
  machineCallCoordinator: MachineCallCoordinator,
) {
  const { env, repository } = options;
  const sandboxDriver =
    options.sandboxDriver ??
    new E2bSandboxDriver({
      apiKey: env.E2B_API_KEY,
      template: env.E2B_TEMPLATE,
      defaultTimeoutMs: env.E2B_SANDBOX_TIMEOUT_MS,
    });
  let executionTargetRouter: ExecutionTargetRouter | undefined;
  const cloudSandboxManager = new CloudSandboxManager({
    repository,
    driver: sandboxDriver,
    registry,
    sandboxTemplate: env.E2B_TEMPLATE,
    sandboxTimeoutMs: env.E2B_SANDBOX_TIMEOUT_MS,
    clock: options.sandboxClock,
    idleTimeoutMs:
      options.sandboxIdleTimeoutMs ?? env.BOTS_SANDBOX_IDLE_TIMEOUT_MS,
    onStatusChange: (userId: string, status: ExecutionTargetStatus) => {
      void executionTargetRouter
        ?.broadcastStatus(userId, status)
        .catch((err: unknown) => {
          app.log.warn({ err, userId }, 'Failed to broadcast execution target status');
        });
    },
  });
  executionTargetRouter = new ExecutionTargetRouter({
    repository,
    cloudSandboxManager,
    machineRegistry,
    machineCallCoordinator,
    registry,
  });
  return { cloudSandboxManager, executionTargetRouter };
}

async function registerPluginsAndRoutes(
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
    env, repository, wsTicketStore: ctx.wsTicketStore, registry: ctx.registry,
    onSessionRevoked: async (sessionId, reason, userId) => {
      await ctx.browserLiveSessionManager.revokeByAuthSessionId(sessionId, reason);
      if (userId) ctx.handoffRegistry.clearAutoHandoffSuppressionsForUser(userId);
      await options.onSessionRevoked?.(sessionId, reason);
    },
    pushService: ctx.pushService,
  });
  registerAttachmentRoutes(app, { env, repository, attachmentStorage: ctx.attachmentStorage, nowMs: options.attachmentNowMs });
  registerVoiceRoutes(app, { env, repository, sttProvider: ctx.sttProvider, nowMs: options.voiceNowMs });
  registerConnectorOAuthRoutes(app, ctx.connectorOAuthService);
  await registerRoutineWebhookRoutes(app, { repository, routineDispatcher: ctx.routineDispatcher, routineScheduler: ctx.routineScheduler });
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
    skillDraftGenerator: options.skillDraftGenerator ?? new AnthropicHttpSkillDraftGenerator({ model: env.BOTS_LLM_MODEL, apiKey: env.ANTHROPIC_API_KEY, authToken: env.ANTHROPIC_AUTH_TOKEN, baseUrl: env.ANTHROPIC_BASE_URL }),
    skillDraftTimeoutMs: options.skillDraftTimeoutMs,
    voiceSttEnabled: Boolean(ctx.sttProvider),
    modelTierStatuses: ctx.modelTierPreflight.clientStatus,
    allowInsecureLocalhost: env.NODE_ENV !== 'production',
  });
}

function createServerOrchestrator(
  options: BuildServerOptions,
  infra: {
    app: FastifyInstance;
    sessionStore: BotsSessionStore;
    registry: WsConnectionRegistry;
    cloudSandboxManager: CloudSandboxManager;
    executionTargetRouter: ExecutionTargetRouter;
    approvalCoordinator: ApprovalCoordinator;
    handoffRegistry: HandoffRegistry;
    awaitHandoffTeardown: (approvalId: string, reason?: string) => Promise<void>;
    machineRegistry: MachineRegistry;
    connectorEncryptionKey: Buffer;
    secretEncryptionKey: Buffer;
    connectorOAuthService: ConnectorOAuthService;
    memoryProvider: MemoryProvider;
    attachmentStorage: AttachmentStorage;
    modelTierPreflight: ModelTierPreflight;
    routineRuntime: RoutineRuntimeConfig;
    onApprovalRequested: (notice: ApprovalAlertNotice) => void;
  },
): SessionOrchestrator {
  const { env, repository } = options;
  return new SessionOrchestrator({
    repository,
    sessionStore: infra.sessionStore,
    runner: inferenceRunnerOf(options),
    registry: infra.registry,
    model: env.BOTS_LLM_MODEL,
    modelTierPreflight: infra.modelTierPreflight,
    runBudgetDefaults: options.runBudgetDefaults
      ? {
          ...resolveRunBudgetDefaultsFromEnv(env),
          ...options.runBudgetDefaults,
        }
      : resolveRunBudgetDefaultsFromEnv(env),
    logger: infra.app.log,
    leaseTtlMs: env.BOTS_SESSION_LEASE_TTL_MS,
    heartbeatIntervalMs: env.BOTS_RUN_HEARTBEAT_INTERVAL_MS,
    staleThresholdMs: env.BOTS_RUN_STALE_THRESHOLD_MS,
    sweepIntervalMs: env.BOTS_RUN_SWEEP_INTERVAL_MS,
    bufferRetentionMs: env.BOTS_RUN_BUFFER_RETENTION_MS,
    cloudSandboxManager: infra.cloudSandboxManager,
    executionTargetRouter: infra.executionTargetRouter,
    approvalCoordinator: infra.approvalCoordinator,
    handoffRegistry: infra.handoffRegistry,
    awaitHandoffTeardown: infra.awaitHandoffTeardown,
    machineRegistry: infra.machineRegistry,
    connectorEncryptionKey: infra.connectorEncryptionKey,
    secretEncryptionKey: infra.secretEncryptionKey,
    connectorOAuthService: infra.connectorOAuthService,
    memoryProvider: infra.memoryProvider,
    attachmentStorage: infra.attachmentStorage,
    attachmentSignedUrlTtlSec: env.ATTACHMENT_SIGNED_URL_TTL_SEC,
    attachmentMaxPerMessage: env.ATTACHMENT_MAX_PER_MESSAGE,
    groupResponderRouter:
      options.groupResponderRouter ??
      new AnthropicHttpGroupResponderRouter({
        model: env.BOTS_GROUP_ROUTER_MODEL ?? env.BOTS_LLM_MODEL,
        apiKey: env.ANTHROPIC_API_KEY,
        authToken: env.ANTHROPIC_AUTH_TOKEN,
        baseUrl: env.ANTHROPIC_BASE_URL,
        fetchFn: options.groupRouterFetchFn,
      }),
    routineRuntime: infra.routineRuntime,
    ...(options.loopThresholds ? { loopThresholds: options.loopThresholds } : {}),
    onApprovalRequested: infra.onApprovalRequested,
  });
}

function createServerCoreInfra(options: BuildServerOptions) {
  const { env, repository } = options;
  const wsTicketStore =
    options.wsTicketStore ?? new WsTicketStore(env.WS_TICKET_TTL_MS);
  const registry = options.registry ?? new WsConnectionRegistry();
  const machineRegistry = options.machineRegistry ?? new MachineRegistry();
  const machineCallCoordinator = new MachineCallCoordinator({
    repository,
    machineRegistry,
  });
  const approvalCoordinator =
    options.approvalCoordinator ??
    new ApprovalCoordinator({ autoApproveAll: env.BOTS_AUTO_APPROVE_ALL });
  const handoffRegistry =
    options.handoffRegistry ?? new HandoffRegistry();
  const sessionStore =
    options.sessionStore ?? new BotsSessionStore(repository);
  const app = Fastify({ logger: env.NODE_ENV === 'development' });
  return {
    app,
    wsTicketStore,
    registry,
    machineRegistry,
    machineCallCoordinator,
    approvalCoordinator,
    handoffRegistry,
    sessionStore,
  };
}

export async function buildServer(
  options: BuildServerOptions,
): Promise<BotsServerContext> {
  const core = createServerCoreInfra(options);
  const encryptionRootSecret = options.env.CONNECTOR_ENCRYPTION_KEY ?? options.env.SESSION_SECRET;
  const connectorEncryptionKey = deriveConnectorEncryptionKey(encryptionRootSecret);
  const secretEncryptionKey = deriveSecretEncryptionKey(encryptionRootSecret);
  let orchestratorRef: SessionOrchestrator | undefined;
  const connectorOAuthService = new ConnectorOAuthService({
    repository: options.repository,
    registry: core.registry,
    encryptionKey: connectorEncryptionKey,
    allowInsecureLocalhost: options.env.NODE_ENV !== 'production',
    publicBaseUrl: options.env.PUBLIC_BASE_URL,
    fallbackPort: options.env.PORT,
    googleWorkspaceOAuthClient: resolveGoogleWorkspaceOAuthClientFromEnv(options.env),
    fetchFn: options.connectorOAuthFetchFn,
    onBotMounted: (botId) => orchestratorRef?.releaseLeasesForBot(botId),
    onConnectorSetupCompleted: async (info) => { await orchestratorRef?.triggerConnectorSetupContinuation(info); },
  });
  const { cloudSandboxManager, executionTargetRouter } = createExecutionInfra(
    options,
    core.app,
    core.registry,
    core.machineRegistry,
    core.machineCallCoordinator,
  );
  const browserLiveSessionManager =
    options.browserLiveSessionManager ??
    new BrowserLiveSessionManager({
      wsTicketStore: core.wsTicketStore,
      cloudSandboxManager,
      handoffLookup: options.handoffLookup ?? core.handoffRegistry,
      clock: options.sandboxClock,
    });
  const handoffTeardown = createHandoffTeardownWiring(
    core.handoffRegistry,
    browserLiveSessionManager,
    { onError: (err, approvalId) => core.app.log.warn({ err, approvalId }, 'Failed to tear down browser live session') },
  );
  const memoryProvider =
    options.memoryProvider ?? createMemoryProviderFromEnv(options.env);
  const attachmentStorage =
    options.attachmentStorage ??
    createAttachmentStorageFromEnv(options.env, {
      nowMs: options.attachmentNowMs,
    });
  const attachmentCleanupSweeper = new AttachmentCleanupSweeper({
    repository: options.repository,
    attachmentStorage,
    orphanTtlMs: options.env.ATTACHMENT_ORPHAN_TTL_MS,
    nowMs: options.attachmentNowMs,
    logger: core.app.log,
  });
  const sttProvider =
    options.sttProvider ?? createSttProviderFromEnv(options.env);
  const pushStore =
    options.pushSubscriptionStore ??
    (options.repository instanceof MySqlBotsRepository
      ? new MysqlPushSubscriptionStore(options.repository.getDb())
      : new InMemoryPushSubscriptionStore());
  const pushService =
    options.pushService ??
    new PushService({
      store: pushStore,
      config: {
        vapidPublicKey: options.env.PUSH_VAPID_PUBLIC_KEY,
        vapidPrivateKey: options.env.PUSH_VAPID_PRIVATE_KEY,
        subject: options.env.PUSH_VAPID_SUBJECT,
      },
      sender: options.pushSender,
    });
  const alertDeps = {
    pushService,
    machineRegistry: core.machineRegistry,
    logger: core.app.log,
  };
  const routineRuntime: RoutineRuntimeConfig = {
    buildWebhookUrlForId: (routineId: string) =>
      buildWebhookUrl(routineId, {
        publicBaseUrl: options.env.PUBLIC_BASE_URL,
        fallbackPort: options.env.PORT,
      }),
    nowMs: options.routineNowMs,
    digestSchedulerEnabled: options.env.CHANNELS_ENABLED,
  };
  const modelTierPreflight = evaluateModelTierPreflightFromEnv(options.env);
  const orchestrator = createServerOrchestrator(options, {
    ...core,
    cloudSandboxManager,
    executionTargetRouter,
    connectorEncryptionKey,
    secretEncryptionKey,
    connectorOAuthService,
    memoryProvider,
    attachmentStorage,
    modelTierPreflight,
    routineRuntime,
    awaitHandoffTeardown: handoffTeardown.awaitTeardown,
    onApprovalRequested: (notice) =>
      notifyApprovalRequested(alertDeps, notice),
  });
  orchestratorRef = orchestrator;
  const routineDispatcher = new RoutineDispatcher({
    repository: options.repository,
    sessionStore: core.sessionStore,
    orchestrator,
    registry: core.registry,
    buildWebhookUrlForId: routineRuntime.buildWebhookUrlForId,
    onTerminalAlert: (alert) => notifyRoutineTerminalAlert(alertDeps, alert),
    logger: core.app.log,
    nowMs: routineRuntime.nowMs,
    retryIntervalMs: options.routineRetryIntervalMs,
    maxRetryWindowMs: options.routineMaxRetryWindowMs,
  });
  const routineScheduler = new RoutineScheduler({
    repository: options.repository,
    registry: core.registry,
    dispatcher: routineDispatcher,
    buildWebhookUrlForId: routineRuntime.buildWebhookUrlForId,
    pollIntervalMs: options.routinePollIntervalMs,
    nowMs: routineRuntime.nowMs,
    logger: core.app.log,
  });
  const telegramClient = new TelegramClient({
    fetchFn: options.channelFetchFn,
  });
  const channelBridge = new ChannelBridge({
    repository: options.repository,
    registry: core.registry,
    orchestrator,
    encryptionKey: connectorEncryptionKey,
    telegramClient,
    publicBaseUrl: options.env.PUBLIC_BASE_URL,
    logger: core.app.log,
  });
  const channelApprovals = new ChannelApprovals({
    repository: options.repository,
    bridge: channelBridge,
    approvalCoordinator: core.approvalCoordinator,
    encryptionKey: connectorEncryptionKey,
    telegramClient,
    logger: core.app.log,
  });
  channelBridge.setApprovalHook(channelApprovals);
  const channelManager = new ChannelManager({
    enabled: options.env.CHANNELS_ENABLED && !options.disableChannelStartup,
    repository: options.repository,
    registry: core.registry,
    encryptionKey: connectorEncryptionKey,
    telegramClient,
    bridge: channelBridge,
    logger: core.app.log,
    pollTimeoutSec: options.telegramPollTimeoutSec,
    backoffBaseMs: options.telegramBackoffBaseMs,
  });
  const { digestScheduler, digestRuntime } = createDigestWiring({ env: options.env, repository: options.repository, registry: core.registry, approvalCoordinator: core.approvalCoordinator, channelBridge, nowMs: options.digestNowMs, logger: core.app.log });
  // Subscribe outbound channel event tap before orchestrator.start() so zero
  // events emitted during recovery or turns are missed.
  const detachChannelBridge = channelBridge.attach();
  // Before serving traffic, so the runs left `running` by a previous process
  // cannot keep their Sessions locked.
  await orchestrator.start();
  attachmentCleanupSweeper.start();
  routineScheduler.start();
  await channelManager.startEnabledChannels();
  if (options.env.CHANNELS_ENABLED && !options.disableDigestStartup) digestScheduler.start();

  const context: BotsServerContext = {
    ...core,
    repository: options.repository,
    modelTierPreflight,
    orchestrator,
    cloudSandboxManager,
    executionTargetRouter,
    browserLiveSessionManager,
    connectorEncryptionKey,
    secretEncryptionKey,
    connectorOAuthService,
    memoryProvider,
    attachmentStorage,
    attachmentCleanupSweeper,
    sttProvider,
    routineDispatcher,
    routineScheduler,
    digestScheduler,
    pushService,
    telegramClient,
    channelBridge,
    channelManager,
  };
  await registerPluginsAndRoutes(core.app, context, options, routineRuntime, digestRuntime);

  core.app.addHook('onClose', async () => {
    // Phase 1: stop scheduling new ticks and abort retry sleeps before
    // aborting active turns so routineScheduler.stop() never stalls.
    routineScheduler.beginStop();
    digestScheduler.beginStop();
    handoffTeardown.unsubscribe();
    detachChannelBridge();
    await digestScheduler.stop();
    await channelManager.dispose();
    core.approvalCoordinator.dispose();
    core.handoffRegistry.dispose();
    await browserLiveSessionManager.dispose();
    core.machineCallCoordinator.dispose();
    await orchestrator.dispose();
    await routineScheduler.stop();
    await attachmentCleanupSweeper.stop();
    await cloudSandboxManager.dispose();
    await options.repository.close();
  });
  return context;
}

function inferenceRunnerOf(options: BuildServerOptions): InferenceRunner {
  return (
    options.inferenceRunner ??
    new ClaudeSdkInferenceRunner({
      anthropicApiKey: options.env.ANTHROPIC_API_KEY,
      anthropicAuthToken: options.env.ANTHROPIC_AUTH_TOKEN,
      anthropicBaseUrl: options.env.ANTHROPIC_BASE_URL,
    })
  );
}

import type { ExecutionTargetStatus } from '@bots/protocol';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import { WsTicketStore } from './auth/ws-ticket-store.js';
import type { ServerEnv } from './config/env.js';
import { CloudSandboxManager } from './execution/cloud-sandbox-manager.js';
import { E2bSandboxDriver } from './execution/e2b-driver.js';
import { ExecutionTargetRouter } from './execution/execution-target-router.js';
import type { SandboxClock } from './execution/sandbox-idle-scheduler.js';
import type { SandboxDriver } from './execution/types.js';
import { ClaudeSdkInferenceRunner } from './orchestrator/claude-sdk-runner.js';
import { ThreadOrchestrator } from './orchestrator/thread-orchestrator.js';
import type { InferenceRunner } from './orchestrator/types.js';
import type { BotsRepository } from './repositories/types.js';
import { registerAuthRoutes } from './routes/auth.js';
import { BotsSessionStore } from './transcript/session-store.js';
import { WsConnectionRegistry } from './ws/connection.js';
import { registerWsGateway } from './ws/gateway.js';
import { MachineCallCoordinator } from './ws/machine-call-coordinator.js';
import type { MachineGatewayConfig } from './ws/machine-gateway.js';
import { MachineRegistry } from './ws/machine-registry.js';

export interface BuildServerOptions {
  env: ServerEnv;
  repository: BotsRepository;
  wsTicketStore?: WsTicketStore;
  registry?: WsConnectionRegistry;
  machineRegistry?: MachineRegistry;
  machineGatewayConfig?: MachineGatewayConfig;
  sessionStore?: BotsSessionStore;
  inferenceRunner?: InferenceRunner;
  sandboxDriver?: SandboxDriver;
  sandboxClock?: SandboxClock;
  sandboxIdleTimeoutMs?: number;
}

export interface BotsServerContext {
  app: FastifyInstance;
  registry: WsConnectionRegistry;
  machineRegistry: MachineRegistry;
  machineCallCoordinator: MachineCallCoordinator;
  wsTicketStore: WsTicketStore;
  repository: BotsRepository;
  sessionStore: BotsSessionStore;
  orchestrator: ThreadOrchestrator;
  cloudSandboxManager: CloudSandboxManager;
  executionTargetRouter: ExecutionTargetRouter;
}

export async function buildServer(
  options: BuildServerOptions,
): Promise<BotsServerContext> {
  const { env, repository } = options;
  const wsTicketStore =
    options.wsTicketStore ?? new WsTicketStore(env.WS_TICKET_TTL_MS);
  const registry = options.registry ?? new WsConnectionRegistry();
  const machineRegistry = options.machineRegistry ?? new MachineRegistry();
  const machineCallCoordinator = new MachineCallCoordinator({
    repository,
    machineRegistry,
  });
  const sessionStore =
    options.sessionStore ?? new BotsSessionStore(repository);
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
      void executionTargetRouter?.broadcastStatus(userId, status);
    },
  });
  executionTargetRouter = new ExecutionTargetRouter({
    repository,
    cloudSandboxManager,
    machineRegistry,
    machineCallCoordinator,
    registry,
  });

  const app = Fastify({
    logger: env.NODE_ENV === 'development',
  });
  const orchestrator = new ThreadOrchestrator({
    repository,
    sessionStore,
    runner: inferenceRunnerOf(options),
    registry,
    model: env.BOTS_LLM_MODEL,
    logger: app.log,
    leaseTtlMs: env.BOTS_THREAD_LEASE_TTL_MS,
    heartbeatIntervalMs: env.BOTS_RUN_HEARTBEAT_INTERVAL_MS,
    staleThresholdMs: env.BOTS_RUN_STALE_THRESHOLD_MS,
    sweepIntervalMs: env.BOTS_RUN_SWEEP_INTERVAL_MS,
    bufferRetentionMs: env.BOTS_RUN_BUFFER_RETENTION_MS,
    cloudSandboxManager,
    executionTargetRouter,
  });
  // Before serving traffic, so the runs left `running` by a previous process
  // cannot keep their Threads locked.
  await orchestrator.start();

  await app.register(fastifyCookie);
  await app.register(fastifyCors, {
    origin:
      env.CORS_ORIGIN ??
      ((origin, callback) => {
        callback(null, origin !== 'null');
      }),
    credentials: true,
  });

  app.get('/healthz', async () => ({
    ok: true as const,
    service: 'bots-server',
    devLoginEnabled: env.ENABLE_DEV_LOGIN && env.NODE_ENV !== 'production',
  }));

  registerAuthRoutes(app, {
    env,
    repository,
    wsTicketStore,
    registry,
  });

  registerWsGateway(app, {
    repository,
    wsTicketStore,
    registry,
    machineRegistry,
    machineCallCoordinator,
    machineGatewayConfig: options.machineGatewayConfig,
    orchestrator,
    cloudSandboxManager,
    executionTargetRouter,
  });

  app.addHook('onClose', async () => {
    machineCallCoordinator.dispose();
    await cloudSandboxManager.dispose();
    await orchestrator.dispose();
    await repository.close();
  });

  return {
    app,
    registry,
    machineRegistry,
    machineCallCoordinator,
    wsTicketStore,
    repository,
    sessionStore,
    orchestrator,
    cloudSandboxManager,
    executionTargetRouter,
  };
}

function inferenceRunnerOf(options: BuildServerOptions): InferenceRunner {
  return (
    options.inferenceRunner ??
    new ClaudeSdkInferenceRunner({
      anthropicApiKey: options.env.ANTHROPIC_API_KEY,
      anthropicBaseUrl: options.env.ANTHROPIC_BASE_URL,
    })
  );
}

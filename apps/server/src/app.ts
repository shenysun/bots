import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyWebsocket from '@fastify/websocket';
import { WsTicketStore } from './auth/ws-ticket-store.js';
import type { ServerEnv } from './config/env.js';
import { CloudSandboxManager } from './execution/cloud-sandbox-manager.js';
import { E2bSandboxDriver } from './execution/e2b-driver.js';
import type { SandboxClock } from './execution/sandbox-idle-scheduler.js';
import type { SandboxDriver } from './execution/types.js';
import { ClaudeSdkInferenceRunner } from './orchestrator/claude-sdk-runner.js';
import { ThreadOrchestrator } from './orchestrator/thread-orchestrator.js';
import type { InferenceRunner } from './orchestrator/types.js';
import type { BotsRepository } from './repositories/types.js';
import { registerAuthRoutes } from './routes/auth.js';
import { BotsSessionStore } from './transcript/session-store.js';
import { registerWsGateway, WsConnectionRegistry } from './ws/gateway.js';

export interface BuildServerOptions {
  env: ServerEnv;
  repository: BotsRepository;
  wsTicketStore?: WsTicketStore;
  registry?: WsConnectionRegistry;
  sessionStore?: BotsSessionStore;
  inferenceRunner?: InferenceRunner;
  sandboxDriver?: SandboxDriver;
  sandboxClock?: SandboxClock;
  sandboxIdleTimeoutMs?: number;
}

export interface BotsServerContext {
  app: FastifyInstance;
  registry: WsConnectionRegistry;
  wsTicketStore: WsTicketStore;
  repository: BotsRepository;
  sessionStore: BotsSessionStore;
  orchestrator: ThreadOrchestrator;
  cloudSandboxManager: CloudSandboxManager;
}

export async function buildServer(
  options: BuildServerOptions,
): Promise<BotsServerContext> {
  const { env, repository } = options;
  const wsTicketStore =
    options.wsTicketStore ?? new WsTicketStore(env.WS_TICKET_TTL_MS);
  const registry = options.registry ?? new WsConnectionRegistry();
  const sessionStore = options.sessionStore ?? new BotsSessionStore(repository);
  const runner =
    options.inferenceRunner ??
    new ClaudeSdkInferenceRunner({
      anthropicApiKey: env.ANTHROPIC_API_KEY,
      anthropicBaseUrl: env.ANTHROPIC_BASE_URL,
    });
  const sandboxDriver =
    options.sandboxDriver ??
    new E2bSandboxDriver({
      apiKey: env.E2B_API_KEY,
      template: env.E2B_TEMPLATE,
      defaultTimeoutMs: env.E2B_SANDBOX_TIMEOUT_MS,
    });
  const cloudSandboxManager = new CloudSandboxManager({
    repository,
    driver: sandboxDriver,
    registry,
    sandboxTemplate: env.E2B_TEMPLATE,
    sandboxTimeoutMs: env.E2B_SANDBOX_TIMEOUT_MS,
    clock: options.sandboxClock,
    idleTimeoutMs:
      options.sandboxIdleTimeoutMs ?? env.BOTS_SANDBOX_IDLE_TIMEOUT_MS,
  });
  const orchestrator = new ThreadOrchestrator({
    repository,
    sessionStore,
    runner,
    registry,
    model: env.BOTS_LLM_MODEL,
    leaseTtlMs: env.BOTS_THREAD_LEASE_TTL_MS,
    cloudSandboxManager,
  });

  const app = Fastify({
    logger: env.NODE_ENV === 'development',
  });

  await app.register(fastifyCookie);
  await app.register(fastifyCors, {
    origin: env.CORS_ORIGIN ?? true,
    credentials: true,
  });
  await app.register(fastifyWebsocket);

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
    orchestrator,
    cloudSandboxManager,
  });

  app.addHook('onClose', async () => {
    await cloudSandboxManager.dispose();
    await orchestrator.dispose();
    await repository.close();
  });

  return {
    app,
    registry,
    wsTicketStore,
    repository,
    sessionStore,
    orchestrator,
    cloudSandboxManager,
  };
}

import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyWebsocket from '@fastify/websocket';
import { WsTicketStore } from './auth/ws-ticket-store.js';
import type { ServerEnv } from './config/env.js';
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
}

export interface BotsServerContext {
  app: FastifyInstance;
  registry: WsConnectionRegistry;
  wsTicketStore: WsTicketStore;
  repository: BotsRepository;
  sessionStore: BotsSessionStore;
  orchestrator: ThreadOrchestrator;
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
  const orchestrator = new ThreadOrchestrator({
    repository,
    sessionStore,
    runner,
    registry,
    model: env.BOTS_LLM_MODEL,
    leaseTtlMs: env.BOTS_THREAD_LEASE_TTL_MS,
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
  });

  app.addHook('onClose', async () => {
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
  };
}

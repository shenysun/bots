import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyWebsocket from '@fastify/websocket';
import { WsTicketStore } from './auth/ws-ticket-store.js';
import type { ServerEnv } from './config/env.js';
import type { BotsRepository } from './repositories/types.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerWsGateway, WsConnectionRegistry } from './ws/gateway.js';

export interface BuildServerOptions {
  env: ServerEnv;
  repository: BotsRepository;
  wsTicketStore?: WsTicketStore;
  registry?: WsConnectionRegistry;
}

export interface BotsServerContext {
  app: FastifyInstance;
  registry: WsConnectionRegistry;
  wsTicketStore: WsTicketStore;
  repository: BotsRepository;
}

export async function buildServer(
  options: BuildServerOptions,
): Promise<BotsServerContext> {
  const { env, repository } = options;
  const wsTicketStore =
    options.wsTicketStore ?? new WsTicketStore(env.WS_TICKET_TTL_MS);
  const registry = options.registry ?? new WsConnectionRegistry();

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
  });

  app.addHook('onClose', async () => {
    await repository.close();
  });

  return {
    app,
    registry,
    wsTicketStore,
    repository,
  };
}

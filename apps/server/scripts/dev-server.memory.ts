import { randomBytes } from 'node:crypto';
import { buildServer } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

/**
 * Local dev entry that runs the real server (HTTP + `/ws` + `/ws/machine`)
 * against the in-memory repository, so no MySQL instance is needed.
 * State is lost on restart; use `src/index.ts` for real persistence.
 */
const env = parseServerEnv({
  ...process.env,
  NODE_ENV: 'development',
  HOST: process.env['HOST'] ?? '127.0.0.1',
  PORT: process.env['PORT'] ?? '3000',
  SESSION_SECRET:
    process.env['SESSION_SECRET'] ?? randomBytes(32).toString('hex'),
  ENABLE_DEV_LOGIN: 'true',
  BOTS_LLM_MODEL: process.env['BOTS_LLM_MODEL'] ?? 'claude-sonnet-4-6',
});

const context = await buildServer({
  env,
  repository: new InMemoryBotsRepository(),
});
await context.app.listen({ port: env.PORT, host: env.HOST });

process.stdout.write(
  `[dev] bots-server (in-memory) on http://${env.HOST}:${env.PORT}\n` +
    '[dev] quick login: dev@bots.local (ENABLE_DEV_LOGIN=true)\n' +
    '[dev] state is not persisted — restart resets every account\n',
);

let closing = false;
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  void context.app.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
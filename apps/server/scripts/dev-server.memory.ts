import { randomBytes } from 'node:crypto';
import { buildServer } from '../src/app.js';
import { loadServerConfig } from '../src/config/load-config.js';
import { writeModelTierStartupWarnings } from '../src/orchestrator/model-tiers.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

/**
 * Local dev entry that runs the real server (HTTP + `/ws` + `/ws/machine`)
 * against the in-memory repository, so no MySQL instance is needed.
 * State is lost on restart; use `src/index.ts` for real persistence.
 */
const { env, loadedFiles } = loadServerConfig({
  defaults: {
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: '3000',
    SESSION_SECRET: randomBytes(32).toString('hex'),
    ENABLE_DEV_LOGIN: 'true',
    BOTS_LLM_MODEL: 'claude-sonnet-4-6',
  },
});

const context = await buildServer({
  env,
  repository: new InMemoryBotsRepository(),
});

// Register shutdown handlers before listening/printing readiness so an immediate SIGTERM exits cleanly.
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

writeModelTierStartupWarnings(context.modelTierPreflight.startupWarnings);
await context.app.listen({ port: env.PORT, host: env.HOST });

const hasCredentials = Boolean(
  env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN,
);
const configSummary =
  loadedFiles.length > 0 ? loadedFiles.join(', ') : 'none (defaults + env)';
process.stdout.write(
  `[dev] bots-server (in-memory) on http://${env.HOST}:${env.PORT}\n` +
    `[dev] config: ${configSummary}\n` +
    `[dev] model: ${env.BOTS_LLM_MODEL}` +
    (env.ANTHROPIC_BASE_URL ? ` via ${env.ANTHROPIC_BASE_URL}` : '') +
    ` (credentials: ${hasCredentials ? 'configured' : 'missing'})\n` +
    '[dev] quick login: dev@bots.local (ENABLE_DEV_LOGIN=true)\n' +
    (env.BOTS_AUTO_APPROVE_ALL
      ? '[dev] WARNING: BOTS_AUTO_APPROVE_ALL=true — all execution approvals are bypassed\n'
      : '') +
    '[dev] state is not persisted — restart resets every account\n',
);
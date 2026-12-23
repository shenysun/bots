import { randomBytes } from 'node:crypto';
import {
  buildServer,
  InMemoryBotsRepository,
  InMemoryCloudSandboxDriver,
  parseServerEnv,
} from '@bots/server/testing';
import {
  DEFAULT_E2E_HOST,
  DEFAULT_E2E_SERVER_PORT,
  getWorktreeHeadCommit,
} from './config.js';
import { ScriptedInferenceRunner } from './scripted-inference.js';

const port = Number(process.env.PORT ?? DEFAULT_E2E_SERVER_PORT);
const host = process.env.HOST?.trim() || DEFAULT_E2E_HOST;
const isLive = process.env.E2E_LIVE === '1';
const buildCommit =
  process.env.BOTS_BUILD_COMMIT?.trim() || getWorktreeHeadCommit() || undefined;

const env = parseServerEnv({
  ...process.env,
  NODE_ENV: 'test',
  HOST: host,
  PORT: String(port),
  SESSION_SECRET:
    process.env.SESSION_SECRET?.trim() || randomBytes(32).toString('hex'),
  ENABLE_DEV_LOGIN: 'true',
  MEMORY_PROVIDER: 'in_memory',
  ATTACHMENT_STORAGE_DRIVER: 'memory',
  ...(buildCommit ? { BOTS_BUILD_COMMIT: buildCommit } : {}),
});

const context = await buildServer({
  env,
  repository: new InMemoryBotsRepository(),
  storageMode: 'memory',
  ...(buildCommit ? { buildCommit } : {}),
  sandboxDriver: new InMemoryCloudSandboxDriver(),
  ...(isLive ? {} : { inferenceRunner: new ScriptedInferenceRunner() }),
});

await context.app.listen({ port: env.PORT, host: env.HOST });
process.stdout.write(
  `[e2e:server] listening on http://${env.HOST}:${env.PORT} ` +
    `(storageMode=memory, inference=${isLive ? 'live-sdk' : 'scripted'}` +
    `${buildCommit ? `, buildCommit=${buildCommit}` : ''})\n`,
);

let closing = false;
const shutdown = (): void => {
  if (closing) {
    return;
  }
  closing = true;
  void context.app.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

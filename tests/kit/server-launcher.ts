import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildServer,
  InMemoryBotsRepository,
  InMemoryCloudSandboxDriver,
  parseServerEnv,
  type BuildServerOptions,
} from '@bots/server/testing';
import {
  DEFAULT_E2E_HOST,
  DEFAULT_E2E_SERVER_PORT,
  getWorktreeHeadCommit,
} from './config.js';
import { ScriptedInferenceRunner } from './scripted-inference.js';

export interface E2eServerLauncherOptions {
  readonly mode: 'scripted' | 'live-sdk';
  readonly buildCommit: string | undefined;
  readonly buildOptions: BuildServerOptions;
}

export function createE2eServerOptions(
  rawEnv: Readonly<Record<string, string | undefined>> = process.env,
): E2eServerLauncherOptions {
  const port = Number(rawEnv.PORT ?? DEFAULT_E2E_SERVER_PORT);
  const host = rawEnv.HOST?.trim() || DEFAULT_E2E_HOST;
  const isLive = rawEnv.E2E_LIVE === '1';
  const buildCommit =
    rawEnv.BOTS_BUILD_COMMIT?.trim() || getWorktreeHeadCommit() || undefined;

  const env = parseServerEnv({
    ...rawEnv,
    NODE_ENV: 'test',
    HOST: host,
    PORT: String(port),
    SESSION_SECRET:
      rawEnv.SESSION_SECRET?.trim() || randomBytes(32).toString('hex'),
    ENABLE_DEV_LOGIN: 'true',
    MEMORY_PROVIDER: 'in_memory',
    ATTACHMENT_STORAGE_DRIVER: 'memory',
    ...(buildCommit ? { BOTS_BUILD_COMMIT: buildCommit } : {}),
  });

  const buildOptions: BuildServerOptions = {
    env,
    repository: new InMemoryBotsRepository(),
    storageMode: 'memory',
    ...(buildCommit ? { buildCommit } : {}),
    sandboxDriver: new InMemoryCloudSandboxDriver(),
    // When E2E_LIVE=1, omit inferenceRunner so buildServer instantiates the real ClaudeSdkInferenceRunner.
    ...(isLive ? {} : { inferenceRunner: new ScriptedInferenceRunner() }),
  };

  return {
    mode: isLive ? 'live-sdk' : 'scripted',
    buildCommit,
    buildOptions,
  };
}

async function startServerFromCli(): Promise<void> {
  const { mode, buildCommit, buildOptions } = createE2eServerOptions(
    process.env,
  );
  const context = await buildServer(buildOptions);

  await context.app.listen({
    port: buildOptions.env.PORT,
    host: buildOptions.env.HOST,
  });
  process.stdout.write(
    `[e2e:server] listening on http://${buildOptions.env.HOST}:${buildOptions.env.PORT} ` +
      `(storageMode=memory, inference=${mode}` +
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
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  await startServerFromCli();
}

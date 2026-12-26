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
import { ScriptedGroupResponderRouter } from './scripted-group.js';
import { ScriptedInferenceRunner } from './scripted-inference.js';

export interface E2eServerLauncherOptions {
  readonly mode: 'scripted' | 'live-sdk';
  readonly buildCommit: string | undefined;
  readonly buildOptions: BuildServerOptions;
}

const E2E_BROWSER_CLIENT_PATH = '/opt/bots-browser/browser-client.mjs';
const E2E_BROWSER_EGRESS_GUARD_PATH = '/opt/bots-browser/egress-guard.mjs';
const E2E_FALLBACK_JPEG_BASE64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01,
  0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
]).toString('base64');

function createE2eSandboxDriver(): InMemoryCloudSandboxDriver {
  const driver = new InMemoryCloudSandboxDriver();
  driver.setCommandHandler((command) => {
    const match = /browser-client\.mjs\s+'([^']+)'/.exec(command);
    if (!match?.[1]) {
      return { exitCode: 0, stdout: `executed:${command}\n`, stderr: '' };
    }
    const { method } = JSON.parse(
      Buffer.from(match[1], 'base64').toString('utf8'),
    ) as { method: string };
    const result =
      method === 'browser_screenshot'
        ? {
            url: 'https://example.com/login',
            title: 'E2E Sign In',
            mimeType: 'image/jpeg',
            base64: E2E_FALLBACK_JPEG_BASE64,
            width: 1,
            height: 1,
          }
        : method === 'browser_tab_list'
          ? {
              tabs: [
                {
                  tabId: 'e2e-tab-1',
                  url: 'https://example.com/login',
                  title: 'E2E Sign In',
                  active: true,
                },
              ],
            }
          : method === 'browser_snapshot'
            ? {
                url: 'https://example.com/login',
                title: 'E2E Sign In',
                activeTabId: 'e2e-tab-1',
                tabs: [
                  {
                    tabId: 'e2e-tab-1',
                    url: 'https://example.com/login',
                    title: 'E2E Sign In',
                    active: true,
                  },
                ],
                snapshot: 'Sign in required.',
                truncated: false,
              }
            : {
                running: true,
                url: 'https://example.com/login',
                title: 'E2E Sign In',
                tabId: 'e2e-tab-1',
              };
    return {
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, result }),
      stderr: '',
    };
  });

  const baseCreate = driver.createSandbox.bind(driver);
  driver.createSandbox = async () => {
    const instance = await baseCreate();
    await instance.writeFileText(E2E_BROWSER_CLIENT_PATH, '// e2e stub');
    await instance.writeFileText(E2E_BROWSER_EGRESS_GUARD_PATH, '// e2e stub');
    return instance;
  };
  return driver;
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
    sandboxDriver: createE2eSandboxDriver(),
    // When E2E_LIVE=1, omit inferenceRunner and groupResponderRouter so buildServer uses live defaults.
    ...(isLive
      ? {}
      : {
          inferenceRunner: new ScriptedInferenceRunner(),
          groupResponderRouter: new ScriptedGroupResponderRouter(),
        }),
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

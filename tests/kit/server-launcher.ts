import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BrowserActActionSchema,
  type BrowserChallengeSignals,
  type BrowserTabSummary,
} from '@bots/protocol';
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
const DEFAULT_E2E_TAB_ID = 'e2e-tab-1';
const BOT_WALL_CHALLENGE_SIGNALS: BrowserChallengeSignals = {
  httpStatus: 403,
  wafHeaders: ['cf-mitigated:challenge'],
};
const E2E_FALLBACK_JPEG_BASE64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01,
  0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
]).toString('base64');

interface E2eBrowserTabState {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly snapshot: string;
  readonly blocked: boolean;
  readonly challengeSignals?: BrowserChallengeSignals;
}

function isSyntheticBotWallUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === 'challenge.e2e.test' &&
      (parsed.pathname === '/cf-wall' || parsed.pathname === '/deny-wall')
    );
  } catch {
    return false;
  }
}

function toTabSummary(state: E2eBrowserTabState): BrowserTabSummary {
  return {
    tabId: state.tabId,
    url: state.url,
    title: state.title,
    active: true,
  };
}

export function createE2eSandboxDriver(): InMemoryCloudSandboxDriver {
  const driver = new InMemoryCloudSandboxDriver();
  const tabStates = new Map<string, E2eBrowserTabState>();

  const getTabState = (sandboxId: string, tabId: string): E2eBrowserTabState =>
    tabStates.get(`${sandboxId}:${tabId}`) ?? {
      tabId,
      url: 'https://example.com/login',
      title: 'E2E Sign In',
      snapshot: 'Sign in required.',
      blocked: false,
    };

  const setTabState = (
    sandboxId: string,
    next: E2eBrowserTabState,
  ): E2eBrowserTabState => {
    tabStates.set(`${sandboxId}:${next.tabId}`, next);
    return next;
  };

  driver.setCommandHandler((command, options, instance) => {
    const match = /browser-client\.mjs\s+'([^']+)'/.exec(command);
    if (!match?.[1]) {
      const envs = options.envs;
      const expanded = envs
        ? command.replace(
            /\$\{(#)?([A-Z][A-Z0-9_]*)\}|\$([A-Z][A-Z0-9_]*)/g,
            (
              rawMatch,
              lenPrefix: string | undefined,
              braced: string | undefined,
              bare: string | undefined,
            ) => {
              const key = braced ?? bare ?? '';
              if (!Object.prototype.hasOwnProperty.call(envs, key)) {
                return rawMatch;
              }
              const val = envs[key] ?? '';
              return lenPrefix ? String(val.length) : val;
            },
          )
        : command;
      return { exitCode: 0, stdout: `executed:${expanded}\n`, stderr: '' };
    }
    const { method, args = {} } = JSON.parse(
      Buffer.from(match[1], 'base64').toString('utf8'),
    ) as { method: string; args?: Record<string, unknown> };
    const tabId =
      typeof args.tabId === 'string' && args.tabId.trim().length > 0
        ? args.tabId.trim()
        : DEFAULT_E2E_TAB_ID;
    let state = getTabState(instance.sandboxId, tabId);

    let result: unknown;
    if (method === 'browser_navigate') {
      const action =
        typeof args.action === 'string'
          ? args.action
          : typeof args.url === 'string'
            ? 'goto'
            : 'list_tabs';
      if (
        (action === 'goto' || action === 'new_tab') &&
        typeof args.url === 'string'
      ) {
        state = setTabState(
          instance.sandboxId,
          isSyntheticBotWallUrl(args.url)
            ? {
                tabId,
                url: args.url,
                title: 'Just a moment...',
                snapshot: 'Cloudflare verification challenge active.',
                blocked: true,
                challengeSignals: BOT_WALL_CHALLENGE_SIGNALS,
              }
            : {
                tabId,
                url: args.url,
                title: 'E2E Page',
                snapshot: 'Page ready.',
                blocked: false,
              },
        );
      }
      const isPageLoading =
        action === 'goto' ||
        action === 'reload' ||
        action === 'back' ||
        action === 'forward' ||
        (action === 'new_tab' &&
          typeof args.url === 'string' &&
          args.url.trim().length > 0);
      result = {
        url: state.url,
        title: state.title,
        activeTabId: state.tabId,
        tabs: [toTabSummary(state)],
        ...(isPageLoading && state.challengeSignals
          ? { challengeSignals: state.challengeSignals }
          : {}),
      };
    } else if (method === 'browser_snapshot') {
      if (args.clearChallengeCache === true && state.blocked) {
        state = setTabState(instance.sandboxId, {
          tabId,
          url: 'https://challenge.e2e.test/dashboard',
          title: 'E2E Dashboard',
          snapshot: 'Dashboard loaded after verification.',
          blocked: false,
        });
      }
      result = {
        url: state.url,
        title: state.title,
        activeTabId: state.tabId,
        tabs: [toTabSummary(state)],
        snapshot: state.snapshot,
        truncated: false,
        ...(state.challengeSignals
          ? { challengeSignals: state.challengeSignals }
          : {}),
      };
    } else if (method === 'browser_act') {
      const parsedAction = BrowserActActionSchema.safeParse(args.action);
      const action = parsedAction.success ? parsedAction.data : 'click';
      const isPassiveAction = action === 'hover' || action === 'scroll';
      result = {
        action,
        url: state.url,
        title: state.title,
        activeTabId: state.tabId,
        ...(!isPassiveAction && state.challengeSignals
          ? { challengeSignals: state.challengeSignals }
          : {}),
      };
    } else if (method === 'browser_screenshot') {
      result = {
        url: state.url,
        title: state.title,
        mimeType: 'image/jpeg',
        base64: E2E_FALLBACK_JPEG_BASE64,
        width: 1,
        height: 1,
      };
    } else if (method === 'browser_tab_list') {
      result = {
        tabs: [toTabSummary(state)],
      };
    } else {
      result = {
        running: true,
        url: state.url,
        title: state.title,
        tabId: state.tabId,
      };
    }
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

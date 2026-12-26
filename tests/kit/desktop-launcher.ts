import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  chromium,
  _electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import type { E2eConfig } from './config.js';

const REQUIRED_DESKTOP_DIST_FILES = [
  'dist/main/index.mjs',
  'dist/preload/index.cjs',
  'dist/renderer/index.html',
] as const;

export interface DesktopLaunchSpec {
  readonly desktopRoot: string;
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly userDataDir: string;
  readonly trashDir?: string;
}

export interface ResolveDesktopLaunchOptions {
  readonly platform?: NodeJS.Platform;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly userDataDir?: string;
  readonly trashDir?: string;
  readonly resolveElectronExecutable?: (desktopRoot: string) => string;
  readonly resolveBrowserExecutable?: () => string | null;
}

export interface ElectronProcessLike {
  readonly exitCode: number | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', listener: () => void): unknown;
}

export interface ElectronAppLike {
  close(): Promise<void>;
  process(): ElectronProcessLike;
}

export interface CloseDesktopOptions {
  readonly closeTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly preserveUserDataDir?: boolean;
}

export interface LaunchedDesktopApp {
  readonly app: ElectronApplication;
  readonly window: Page;
  readonly userDataDir: string;
  readonly trashDir?: string;
  close(options?: CloseDesktopOptions): Promise<void>;
}

export function resolveDesktopElectronBinary(desktopRoot: string): string {
  const req = createRequire(import.meta.url);
  const electronModulePath = req.resolve('electron', { paths: [desktopRoot] });
  const binaryPath: unknown = req(electronModulePath);
  if (typeof binaryPath !== 'string' || !binaryPath.trim()) {
    throw new Error(
      `Unable to resolve Electron executable from "${desktopRoot}". Run "pnpm install" first.`,
    );
  }
  return binaryPath;
}

export function resolvePlaywrightChromiumExecutable(): string | null {
  try {
    const executablePath = chromium.executablePath();
    return executablePath && existsSync(executablePath) ? executablePath : null;
  } catch {
    return null;
  }
}

function buildSanitizedLaunchEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  serverUrl: string,
  userDataDir: string,
  resolveBrowserExecutable: () => string | null,
  trashDir?: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (
      value === undefined ||
      key === 'ELECTRON_RUN_AS_NODE' ||
      key === 'BOTS_RENDERER_DEV_URL' ||
      key === 'BOTS_TEST_TRASH_DIR'
    ) {
      continue;
    }
    env[key] = value;
  }
  env.BOTS_SERVER_URL = serverUrl;
  env.BOTS_USER_DATA_DIR = userDataDir;
  env.BOTS_TEST_EXPOSE_TRAY_MENU = '1';
  if (trashDir) {
    env.BOTS_TEST_TRASH_DIR = trashDir;
  }
  if (!env.BOTS_BROWSER_EXECUTABLE_PATH?.trim()) {
    const fallbackBrowserPath = resolveBrowserExecutable()?.trim();
    if (fallbackBrowserPath) {
      env.BOTS_BROWSER_EXECUTABLE_PATH = fallbackBrowserPath;
    }
  }
  return env;
}

export function resolveDesktopLaunchSpec(
  config: E2eConfig,
  options: ResolveDesktopLaunchOptions = {},
): DesktopLaunchSpec {
  const desktopRoot = resolve(config.worktreeRoot, 'apps', 'desktop');
  const missing = REQUIRED_DESKTOP_DIST_FILES.filter(
    (relPath) => !existsSync(join(desktopRoot, relPath)),
  );
  if (missing.length > 0) {
    throw new Error(
      `Desktop Electron build artifacts missing (${missing.join(', ')}). ` +
        'Run "pnpm --filter @bots/desktop build" (or "pnpm turbo run build") before launching Desktop E2E.',
    );
  }

  const executablePath = (
    options.resolveElectronExecutable ?? resolveDesktopElectronBinary
  )(desktopRoot);
  const userDataDir =
    options.userDataDir ??
    mkdtempSync(join(tmpdir(), 'bots-e2e-desktop-userdata-'));
  const platform = options.platform ?? process.platform;
  const args =
    platform === 'linux'
      ? [desktopRoot, '--no-sandbox', '--disable-gpu']
      : [desktopRoot];
  const trashDir = options.trashDir?.trim() || undefined;
  const env = buildSanitizedLaunchEnv(
    options.baseEnv ?? process.env,
    config.serverUrl,
    userDataDir,
    options.resolveBrowserExecutable ?? resolvePlaywrightChromiumExecutable,
    trashDir,
  );

  return {
    desktopRoot,
    executablePath,
    args,
    env,
    userDataDir,
    ...(trashDir ? { trashDir } : {}),
  };
}

async function forceTerminateProcess(
  proc: ElectronProcessLike,
  killGraceMs: number,
): Promise<void> {
  if (proc.exitCode !== null) {
    return;
  }
  await new Promise<void>((resolveExit) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(graceTimer);
      clearTimeout(hardTimer);
      resolveExit();
    };
    proc.once('exit', finish);
    try {
      proc.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const graceTimer = setTimeout(() => {
      if (proc.exitCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Process may have already exited.
        }
      }
    }, killGraceMs);
    const hardTimer = setTimeout(finish, killGraceMs * 2);
  });
}

export async function closeDesktopAppSafely(
  appLike: ElectronAppLike,
  userDataDir: string,
  options: CloseDesktopOptions = {},
): Promise<void> {
  const closeTimeoutMs = options.closeTimeoutMs ?? 8_000;
  const killGraceMs = options.killGraceMs ?? 2_000;

  try {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = await Promise.race([
      appLike
        .close()
        .then(() => false)
        .catch(() => true),
      new Promise<boolean>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(true), closeTimeoutMs);
      }),
    ]);
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (timedOut) {
      await forceTerminateProcess(appLike.process(), killGraceMs);
    }
  } finally {
    if (!options.preserveUserDataDir) {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  }
}

export async function launchDesktopApp(
  config: E2eConfig,
  options: ResolveDesktopLaunchOptions = {},
): Promise<LaunchedDesktopApp> {
  const spec = resolveDesktopLaunchSpec(config, options);
  let electronApp: ElectronApplication | null = null;

  try {
    electronApp = await _electron.launch({
      executablePath: spec.executablePath,
      args: [...spec.args],
      env: spec.env,
    });

    const actualUserData = await electronApp.evaluate(({ app }) =>
      app.getPath('userData'),
    );
    if (realpathSync(actualUserData) !== realpathSync(spec.userDataDir)) {
      throw new Error(
        `Electron userData isolation check failed: expected "${spec.userDataDir}", got "${actualUserData}".`,
      );
    }

    const window = await electronApp.firstWindow();
    await window.waitForLoadState('domcontentloaded');

    let closed = false;
    const close = async (closeOptions?: CloseDesktopOptions): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      await closeDesktopAppSafely(electronApp!, spec.userDataDir, closeOptions);
    };

    return {
      app: electronApp,
      window,
      userDataDir: spec.userDataDir,
      ...(spec.trashDir ? { trashDir: spec.trashDir } : {}),
      close,
    };
  } catch (error) {
    const preserveUserDataDir = options.userDataDir !== undefined;
    if (electronApp) {
      await closeDesktopAppSafely(electronApp, spec.userDataDir, {
        preserveUserDataDir,
      });
    } else if (!preserveUserDataDir) {
      rmSync(spec.userDataDir, { recursive: true, force: true });
    }
    throw error;
  }
}

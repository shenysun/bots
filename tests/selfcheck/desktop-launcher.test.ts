import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveE2eConfig } from '../kit/config.js';
import {
  closeDesktopAppSafely,
  resolveDesktopLaunchSpec,
  type ElectronAppLike,
} from '../kit/desktop-launcher.js';

describe('desktop Electron launcher & teardown', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  function makeTempDir(prefix = 'bots-desktop-launcher-test-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function createBuiltDesktopFixture(worktreeRoot: string): string {
    const desktopRoot = join(worktreeRoot, 'apps', 'desktop');
    mkdirSync(join(desktopRoot, 'dist', 'main'), { recursive: true });
    mkdirSync(join(desktopRoot, 'dist', 'preload'), { recursive: true });
    mkdirSync(join(desktopRoot, 'dist', 'renderer'), { recursive: true });
    writeFileSync(join(desktopRoot, 'dist', 'main', 'index.mjs'), '// main\n');
    writeFileSync(
      join(desktopRoot, 'dist', 'preload', 'index.cjs'),
      '// preload\n',
    );
    writeFileSync(
      join(desktopRoot, 'dist', 'renderer', 'index.html'),
      '<!doctype html>\n',
    );
    return desktopRoot;
  }

  it('fails with actionable build instructions when desktop dist outputs are missing', () => {
    const worktreeRoot = makeTempDir();
    const config = resolveE2eConfig({ E2E_RUN_ID: 'selfcheck-missing' }, worktreeRoot);

    expect(() =>
      resolveDesktopLaunchSpec(config, {
        resolveElectronExecutable: () => '/mock/electron',
      }),
    ).toThrow(/pnpm --filter @bots\/desktop build/);
  });

  it('builds an isolated userData launch spec and strips hazardous inherited env vars', () => {
    const worktreeRoot = makeTempDir();
    const desktopRoot = createBuiltDesktopFixture(worktreeRoot);
    const config = resolveE2eConfig(
      {
        E2E_RUN_ID: 'selfcheck-spec',
        E2E_SERVER_PORT: '3199',
      },
      worktreeRoot,
    );

    const spec = resolveDesktopLaunchSpec(config, {
      platform: 'darwin',
      baseEnv: {
        PATH: '/usr/bin',
        ELECTRON_RUN_AS_NODE: '1',
        BOTS_RENDERER_DEV_URL: 'http://127.0.0.1:5173',
      },
      resolveElectronExecutable: () => '/mock/electron',
    });
    tempDirs.push(spec.userDataDir);

    expect(spec.executablePath).toBe('/mock/electron');
    expect(spec.args).toEqual([desktopRoot]);
    expect(existsSync(spec.userDataDir)).toBe(true);
    expect(spec.env.BOTS_USER_DATA_DIR).toBe(spec.userDataDir);
    expect(spec.env.BOTS_SERVER_URL).toBe('http://127.0.0.1:3199');
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(spec.env.BOTS_RENDERER_DEV_URL).toBeUndefined();
  });

  it('adds headless-safe Linux flags only on linux platform', () => {
    const worktreeRoot = makeTempDir();
    const desktopRoot = createBuiltDesktopFixture(worktreeRoot);
    const config = resolveE2eConfig({ E2E_RUN_ID: 'selfcheck-linux' }, worktreeRoot);

    const spec = resolveDesktopLaunchSpec(config, {
      platform: 'linux',
      baseEnv: { DISPLAY: ':99' },
      resolveElectronExecutable: () => '/mock/electron',
    });
    tempDirs.push(spec.userDataDir);

    expect(spec.args).toEqual([desktopRoot, '--no-sandbox', '--disable-gpu']);
    expect(spec.env.DISPLAY).toBe(':99');
  });

  it('injects BOTS_BROWSER_EXECUTABLE_PATH from fallback when unset and leaves unset when fallback returns null', () => {
    const worktreeRoot = makeTempDir();
    createBuiltDesktopFixture(worktreeRoot);
    const config = resolveE2eConfig(
      { E2E_RUN_ID: 'selfcheck-browser-fallback' },
      worktreeRoot,
    );

    const specWithFallback = resolveDesktopLaunchSpec(config, {
      platform: 'darwin',
      baseEnv: { PATH: '/usr/bin' },
      resolveElectronExecutable: () => '/mock/electron',
      resolveBrowserExecutable: () => '/mock/playwright/chromium',
    });
    tempDirs.push(specWithFallback.userDataDir);

    expect(specWithFallback.env.BOTS_BROWSER_EXECUTABLE_PATH).toBe(
      '/mock/playwright/chromium',
    );

    const specWithoutFallback = resolveDesktopLaunchSpec(config, {
      platform: 'darwin',
      baseEnv: { PATH: '/usr/bin' },
      resolveElectronExecutable: () => '/mock/electron',
      resolveBrowserExecutable: () => null,
    });
    tempDirs.push(specWithoutFallback.userDataDir);

    expect(
      specWithoutFallback.env.BOTS_BROWSER_EXECUTABLE_PATH,
    ).toBeUndefined();
  });

  it('preserves explicit BOTS_BROWSER_EXECUTABLE_PATH override without calling fallback', () => {
    const worktreeRoot = makeTempDir();
    createBuiltDesktopFixture(worktreeRoot);
    const config = resolveE2eConfig(
      { E2E_RUN_ID: 'selfcheck-browser-override' },
      worktreeRoot,
    );
    const resolveBrowserExecutable = vi.fn(() => '/mock/playwright/chromium');

    const spec = resolveDesktopLaunchSpec(config, {
      platform: 'darwin',
      baseEnv: {
        PATH: '/usr/bin',
        BOTS_BROWSER_EXECUTABLE_PATH: '/custom/chrome-binary',
      },
      resolveElectronExecutable: () => '/mock/electron',
      resolveBrowserExecutable,
    });
    tempDirs.push(spec.userDataDir);

    expect(spec.env.BOTS_BROWSER_EXECUTABLE_PATH).toBe('/custom/chrome-binary');
    expect(resolveBrowserExecutable).not.toHaveBeenCalled();
  });

  it('sets BOTS_TEST_TRASH_DIR when trashDir is provided and strips inherited BOTS_TEST_TRASH_DIR otherwise', () => {
    const worktreeRoot = makeTempDir();
    createBuiltDesktopFixture(worktreeRoot);
    const isolatedTrashDir = makeTempDir('bots-isolated-trash-');
    const config = resolveE2eConfig(
      { E2E_RUN_ID: 'selfcheck-trash-dir' },
      worktreeRoot,
    );

    const specWithTrash = resolveDesktopLaunchSpec(config, {
      platform: 'darwin',
      baseEnv: {
        PATH: '/usr/bin',
        BOTS_TEST_TRASH_DIR: '/stale/inherited/trash',
      },
      trashDir: isolatedTrashDir,
      resolveElectronExecutable: () => '/mock/electron',
    });
    tempDirs.push(specWithTrash.userDataDir);

    expect(specWithTrash.trashDir).toBe(isolatedTrashDir);
    expect(specWithTrash.env.BOTS_TEST_TRASH_DIR).toBe(isolatedTrashDir);

    const specWithoutTrash = resolveDesktopLaunchSpec(config, {
      platform: 'darwin',
      baseEnv: {
        PATH: '/usr/bin',
        BOTS_TEST_TRASH_DIR: '/stale/inherited/trash',
      },
      resolveElectronExecutable: () => '/mock/electron',
    });
    tempDirs.push(specWithoutTrash.userDataDir);

    expect(specWithoutTrash.trashDir).toBeUndefined();
    expect(specWithoutTrash.env.BOTS_TEST_TRASH_DIR).toBeUndefined();
  });

  it('closes Electron cleanly and removes the disposable userDataDir', async () => {
    const userDataDir = makeTempDir('bots-userdata-clean-');
    writeFileSync(join(userDataDir, 'desktop-auth-state.json'), '{}');

    const close = vi.fn(async () => undefined);
    const fakeApp: ElectronAppLike = {
      close,
      process: () => ({
        exitCode: 0,
        killed: false,
        kill: vi.fn(() => true),
        once: vi.fn(),
      }),
    };

    await closeDesktopAppSafely(fakeApp, userDataDir, { closeTimeoutMs: 200 });

    expect(close).toHaveBeenCalledOnce();
    expect(existsSync(userDataDir)).toBe(false);
  });

  it('preserves userDataDir across close when preserveUserDataDir is true', async () => {
    const userDataDir = makeTempDir('bots-userdata-preserve-');
    const statePath = join(userDataDir, 'desktop-auth-state.json');
    writeFileSync(statePath, '{"hostMode":"remote_only"}');

    const close = vi.fn(async () => undefined);
    const fakeApp: ElectronAppLike = {
      close,
      process: () => ({
        exitCode: 0,
        killed: false,
        kill: vi.fn(() => true),
        once: vi.fn(),
      }),
    };

    await closeDesktopAppSafely(fakeApp, userDataDir, {
      closeTimeoutMs: 200,
      preserveUserDataDir: true,
    });

    expect(close).toHaveBeenCalledOnce();
    expect(existsSync(userDataDir)).toBe(true);
    expect(existsSync(statePath)).toBe(true);
  });

  it('force-kills a hung tray-resident Electron process on close timeout and still cleans userDataDir', async () => {
    const userDataDir = makeTempDir('bots-userdata-hung-');
    writeFileSync(join(userDataDir, 'desktop-auth-state.json'), '{}');

    const signals: Array<NodeJS.Signals | undefined> = [];
    let exitListener: (() => void) | undefined;
    const proc = {
      exitCode: null as number | null,
      killed: false,
      kill: vi.fn((signal?: NodeJS.Signals) => {
        signals.push(signal);
        if (signal === 'SIGKILL') {
          proc.exitCode = 137;
          proc.killed = true;
          exitListener?.();
        }
        return true;
      }),
      once: vi.fn((_event: 'exit', cb: () => void) => {
        exitListener = cb;
      }),
    };

    const fakeApp: ElectronAppLike = {
      close: () => new Promise<void>(() => undefined),
      process: () => proc,
    };

    await closeDesktopAppSafely(fakeApp, userDataDir, {
      closeTimeoutMs: 30,
      killGraceMs: 30,
    });

    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(existsSync(userDataDir)).toBe(false);
  });
});

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  applyUserDataDirOverride,
  resolveUserDataDirOverride,
} from '../src/main/desktop-config.js';
import {
  DesktopLifecycleController,
  type DesktopAppAdapter,
  type DesktopTrayAdapter,
  type DesktopWindowAdapter,
} from '../src/main/lifecycle-controller.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const MAIN_ENTRY_PATH = join(TEST_DIR, '../src/main/index.ts');

function createStubApp(onSingleInstanceLock: () => void): DesktopAppAdapter {
  return {
    requestSingleInstanceLock: () => {
      onSingleInstanceLock();
      return true;
    },
    quit: vi.fn(),
    showDock: vi.fn(),
    onReady: vi.fn(),
    onSecondInstance: vi.fn(),
    onActivate: vi.fn(),
    onBeforeQuit: vi.fn(),
    onWindowAllClosed: vi.fn(),
  };
}

describe('Desktop userData isolation seam (BOTS_USER_DATA_DIR)', () => {
  it('returns null when BOTS_USER_DATA_DIR is unset or blank', () => {
    expect(resolveUserDataDirOverride({})).toBeNull();
    expect(resolveUserDataDirOverride({ BOTS_USER_DATA_DIR: '   ' })).toBeNull();
  });

  it('resolves relative and absolute BOTS_USER_DATA_DIR paths', () => {
    expect(
      resolveUserDataDirOverride({ BOTS_USER_DATA_DIR: '/tmp/bots-e2e-data' }),
    ).toBe(resolve('/tmp/bots-e2e-data'));
    expect(
      resolveUserDataDirOverride({ BOTS_USER_DATA_DIR: './tmp-profile' }),
    ).toBe(resolve('./tmp-profile'));
  });

  it('applies userData override via app.setPath strictly before single-instance lock', () => {
    const events: string[] = [];
    const setPath = vi.fn((name: 'userData', dir: string) => {
      events.push(`setPath:${name}:${dir}`);
    });

    const applied = applyUserDataDirOverride(
      { setPath },
      { BOTS_USER_DATA_DIR: '/tmp/bots-e2e-isolated' },
    );

    const lifecycle = new DesktopLifecycleController({
      app: createStubApp(() => events.push('requestSingleInstanceLock')),
      createMainWindow: async () => ({} as DesktopWindowAdapter),
      createTray: () => ({} as DesktopTrayAdapter),
    });
    lifecycle.start();

    expect(applied).toBe(resolve('/tmp/bots-e2e-isolated'));
    expect(setPath).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      `setPath:userData:${resolve('/tmp/bots-e2e-isolated')}`,
      'requestSingleInstanceLock',
    ]);
  });

  it('does not call app.setPath when BOTS_USER_DATA_DIR is absent', () => {
    const setPath = vi.fn();
    expect(applyUserDataDirOverride({ setPath }, {})).toBeNull();
    expect(setPath).not.toHaveBeenCalled();
  });

  it('invokes applyUserDataDirOverride before app.getPath and lifecycle.start in main bootstrap', () => {
    const source = readFileSync(MAIN_ENTRY_PATH, 'utf8');
    const bootstrapBody = source.slice(source.indexOf('function bootstrapDesktopMain'));
    const overrideIdx = bootstrapBody.indexOf('applyUserDataDirOverride(');
    const getPathIdx = bootstrapBody.indexOf("app.getPath('userData')");
    const lifecycleStartIdx = bootstrapBody.indexOf('lifecycle.start()');

    expect(overrideIdx).toBeGreaterThan(-1);
    expect(getPathIdx).toBeGreaterThan(overrideIdx);
    expect(lifecycleStartIdx).toBeGreaterThan(overrideIdx);
  });
});

import { describe, expect, it } from 'vitest';
import {
  DesktopLifecycleController,
  type DesktopAppAdapter,
  type DesktopTrayAdapter,
  type DesktopTrayMenuItem,
  type DesktopWindowAdapter,
} from '../src/main/lifecycle-controller.js';
import type { MachineBridgeSnapshot } from '../src/main/machine-bridge-client.js';

class FakeWindow implements DesktopWindowAdapter {
  visible = true;
  minimized = false;
  focused = true;
  destroyed = false;
  hostModeUpdates: Array<'desktop_host' | 'remote_only'> = [];

  private closedHandler: (() => void) | null = null;

  isDestroyed(): boolean {
    return this.destroyed;
  }
  isMinimized(): boolean {
    return this.minimized;
  }
  isVisible(): boolean {
    return this.visible;
  }
  isFocused(): boolean {
    return this.focused;
  }
  show(): void {
    this.visible = true;
  }
  hide(): void {
    this.visible = false;
  }
  restore(): void {
    this.minimized = false;
  }
  focus(): void {
    this.focused = true;
  }
  destroy(): void {
    this.destroyed = true;
    this.visible = false;
    this.focused = false;
    this.closedHandler?.();
  }
  onClose(): void {}
  onClosed(handler: () => void): void {
    this.closedHandler = handler;
  }
  sendHostModeUpdated(mode: 'desktop_host' | 'remote_only'): void {
    this.hostModeUpdates.push(mode);
  }
}

class FakeTray implements DesktopTrayAdapter {
  tooltip = '';
  menuItems: readonly DesktopTrayMenuItem[] = [];
  setToolTip(text: string): void {
    this.tooltip = text;
  }
  setContextMenu(items: readonly DesktopTrayMenuItem[]): void {
    this.menuItems = items;
  }
  onClick(): void {}
  destroy(): void {}
  clickMenuItem(id: string): void {
    const item = this.menuItems.find((m) => m.id === id);
    if (!item || !item.onSelect) {
      throw new Error(`Tray menu item "${id}" not found`);
    }
    item.onSelect();
  }
}

function createBridgeEnv(initialSnapshot: MachineBridgeSnapshot) {
  let currentSnapshot = initialSnapshot;
  let readyHandler: (() => void | Promise<void>) | null = null;
  let bridgeListener: ((snapshot: MachineBridgeSnapshot) => void) | null = null;
  const setRemoteUseCalls: boolean[] = [];
  let browserCloseCount = 0;
  const mainWindows: FakeWindow[] = [];
  const quickCaptureWindows: FakeWindow[] = [];
  const trays: FakeTray[] = [];

  const app: DesktopAppAdapter = {
    requestSingleInstanceLock: () => true,
    quit: () => {},
    onReady: (fn) => {
      readyHandler = fn;
    },
    onSecondInstance: () => {},
    onActivate: () => {},
    onBeforeQuit: () => {},
    onWindowAllClosed: () => {},
  };

  const controller = new DesktopLifecycleController({
    app,
    machineBridge: {
      getSnapshot: () => currentSnapshot,
      subscribe: (listener) => {
        bridgeListener = listener;
        return () => {
          bridgeListener = null;
        };
      },
      setRemoteUseEnabled: (enabled) => {
        setRemoteUseCalls.push(enabled);
        return true;
      },
      dispose: () => {},
    },
    browserController: {
      close: async () => {
        browserCloseCount += 1;
      },
    },
    createMainWindow: async () => {
      const win = new FakeWindow();
      mainWindows.push(win);
      return win;
    },
    createQuickCaptureWindow: async () => {
      const win = new FakeWindow();
      win.visible = false;
      quickCaptureWindows.push(win);
      return win;
    },
    createTray: () => {
      const tray = new FakeTray();
      trays.push(tray);
      return tray;
    },
  });

  return {
    controller,
    mainWindows,
    quickCaptureWindows,
    trays,
    setRemoteUseCalls,
    getBrowserCloseCount: () => browserCloseCount,
    triggerReady: async () => readyHandler?.(),
    emitSnapshot: (next: MachineBridgeSnapshot) => {
      currentSnapshot = next;
      bridgeListener?.(next);
    },
  };
}

describe('DesktopLifecycleController Remote-Only host mode', () => {
  it('renders tray menu truth table across remote_only and desktop_host snapshots while keeping tooltip unchanged', async () => {
    const env = createBridgeEnv({
      status: 'stopped',
      hostMode: 'remote_only',
      remoteUseEnabled: false,
      machine: null,
    });
    expect(env.controller.start()).toBe(true);
    await env.triggerReady();

    const tray = env.trays[0]!;
    expect(tray.tooltip).toBe('Bots Desktop');

    // remote_only while signed out (stopped)
    expect(tray.menuItems.find((i) => i.id === 'status')).toMatchObject({
      label: 'Bots Desktop — Remote-Only',
      enabled: false,
    });
    expect(tray.menuItems.find((i) => i.id === 'remote-use')).toBeUndefined();

    // remote_only even if status were transiently non-stopped
    env.emitSnapshot({
      status: 'connected',
      hostMode: 'remote_only',
      remoteUseEnabled: true,
      machine: null,
    });
    expect(tray.tooltip).toBe('Bots Desktop');
    expect(tray.menuItems.find((i) => i.id === 'status')).toMatchObject({
      label: 'Bots Desktop — Remote-Only',
      enabled: false,
    });
    expect(tray.menuItems.find((i) => i.id === 'remote-use')).toBeUndefined();

    // desktop_host states preserve exact labels and Allow Remote Use checkbox behavior
    const desktopCases: Array<{
      snapshot: MachineBridgeSnapshot;
      expectedLabel: string;
      expectedEnabled: boolean;
      expectedChecked: boolean;
    }> = [
      {
        snapshot: {
          status: 'stopped',
          hostMode: 'desktop_host',
          remoteUseEnabled: false,
          machine: null,
        },
        expectedLabel: 'Bots Desktop — Sign in required',
        expectedEnabled: false,
        expectedChecked: false,
      },
      {
        snapshot: {
          status: 'connecting',
          hostMode: 'desktop_host',
          remoteUseEnabled: false,
          machine: null,
        },
        expectedLabel: 'Bots Desktop — Connecting…',
        expectedEnabled: false,
        expectedChecked: false,
      },
      {
        snapshot: {
          status: 'reconnecting',
          hostMode: 'desktop_host',
          remoteUseEnabled: false,
          machine: null,
        },
        expectedLabel: 'Bots Desktop — Reconnecting…',
        expectedEnabled: false,
        expectedChecked: false,
      },
      {
        snapshot: {
          status: 'connected',
          hostMode: 'desktop_host',
          remoteUseEnabled: true,
          machine: null,
        },
        expectedLabel: 'Bots Desktop — Connected',
        expectedEnabled: true,
        expectedChecked: true,
      },
      {
        snapshot: {
          status: 'connected',
          hostMode: 'desktop_host',
          remoteUseEnabled: false,
          machine: null,
        },
        expectedLabel: 'Bots Desktop — Connected',
        expectedEnabled: true,
        expectedChecked: false,
      },
    ];

    for (const tc of desktopCases) {
      env.emitSnapshot(tc.snapshot);
      expect(tray.menuItems.find((i) => i.id === 'status')).toMatchObject({
        label: tc.expectedLabel,
        enabled: false,
      });
      expect(tray.menuItems.find((i) => i.id === 'remote-use')).toMatchObject({
        label: 'Allow Remote Use',
        type: 'checkbox',
        enabled: tc.expectedEnabled,
        checked: tc.expectedChecked,
      });
    }

    tray.clickMenuItem('remote-use');
    expect(env.setRemoteUseCalls).toEqual([true]);
  });

  it('closes browserController once per transition into remote_only without duplicate or redundant closes', async () => {
    const env = createBridgeEnv({
      status: 'connected',
      hostMode: 'desktop_host',
      remoteUseEnabled: true,
      machine: null,
    });
    env.controller.start();
    await env.triggerReady();
    expect(env.getBrowserCloseCount()).toBe(0);

    // Simultaneous remoteUseEnabled true->false and hostMode desktop_host->remote_only closes once
    env.emitSnapshot({
      status: 'stopped',
      hostMode: 'remote_only',
      remoteUseEnabled: false,
      machine: null,
    });
    expect(env.getBrowserCloseCount()).toBe(1);

    // Repeated remote_only snapshots do not re-trigger close
    env.emitSnapshot({
      status: 'stopped',
      hostMode: 'remote_only',
      remoteUseEnabled: false,
      machine: null,
    });
    expect(env.getBrowserCloseCount()).toBe(1);

    // Switching back to desktop_host does not trigger close
    env.emitSnapshot({
      status: 'connected',
      hostMode: 'desktop_host',
      remoteUseEnabled: false,
      machine: null,
    });
    expect(env.getBrowserCloseCount()).toBe(1);

    // Switching desktop_host (remoteUseEnabled=false) -> remote_only triggers idempotent close once
    env.emitSnapshot({
      status: 'stopped',
      hostMode: 'remote_only',
      remoteUseEnabled: false,
      machine: null,
    });
    expect(env.getBrowserCloseCount()).toBe(2);
  });

  it('pushes HOST_MODE_UPDATED only to alive main window and never to Quick Capture', async () => {
    const env = createBridgeEnv({
      status: 'stopped',
      hostMode: 'desktop_host',
      remoteUseEnabled: false,
      machine: null,
    });
    env.controller.start();
    await env.triggerReady();
    const main = env.mainWindows[0]!;
    const qc = (await env.controller.showOrCreateQuickCapture()) as FakeWindow;

    env.controller.notifyHostModeUpdated('remote_only');
    env.controller.notifyHostModeUpdated('desktop_host');
    expect(main.hostModeUpdates).toEqual(['remote_only', 'desktop_host']);
    expect(qc.hostModeUpdates).toEqual([]);

    main.destroy();
    env.controller.notifyHostModeUpdated('remote_only');
    expect(main.hostModeUpdates).toEqual(['remote_only', 'desktop_host']);
    expect(qc.hostModeUpdates).toEqual([]);
  });
});

import { describe, expect, it, vi } from 'vitest';
import {
  DesktopLifecycleController,
  type DesktopAppAdapter,
  type DesktopGlobalShortcutAdapter,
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
  showCount = 0;
  hideCount = 0;
  focusCount = 0;
  restoreCount = 0;
  destroyCount = 0;
  repositionCount = 0;
  quickCaptureHiddenCount = 0;
  sessionClearedCount = 0;
  sessionUpdatedCount = 0;
  navigatedSessionIds: string[] = [];

  private closeHandler: ((event: { preventDefault: () => void }) => void) | null =
    null;
  private closedHandler: (() => void) | null = null;
  private blurHandler: (() => void) | null = null;

  isDestroyed(): boolean { return this.destroyed; }
  isMinimized(): boolean { return this.minimized; }
  isVisible(): boolean { return this.visible; }
  isFocused(): boolean { return this.focused; }
  show(): void { this.visible = true; this.showCount += 1; }
  hide(): void { this.visible = false; this.hideCount += 1; }
  restore(): void { this.minimized = false; this.restoreCount += 1; }
  focus(): void { this.focused = true; this.focusCount += 1; }
  destroy(): void {
    this.destroyCount += 1; this.destroyed = true; this.visible = false; this.focused = false;
    this.closedHandler?.();
  }
  repositionToCursorDisplay(): void { this.repositionCount += 1; }
  onClose(handler: (event: { preventDefault: () => void }) => void): void { this.closeHandler = handler; }
  onClosed(handler: () => void): void { this.closedHandler = handler; }
  onBlur(handler: () => void): void { this.blurHandler = handler; }
  sendQuickCaptureHidden(): void { this.quickCaptureHiddenCount += 1; }
  sendSessionCleared(): void { this.sessionClearedCount += 1; }
  sendSessionUpdated(): void { this.sessionUpdatedCount += 1; }
  sendNavigateSession(sessionId: string): void { this.navigatedSessionIds.push(sessionId); }
  simulateBlur(): void { this.focused = false; this.blurHandler?.(); }
  simulateUserCloseClick(): { prevented: boolean } {
    let prevented = false;
    this.closeHandler?.({ preventDefault: () => { prevented = true; } });
    if (!prevented) { this.destroyed = true; this.visible = false; this.closedHandler?.(); }
    return { prevented };
  }
}

class FakeTray implements DesktopTrayAdapter {
  tooltip = '';
  menuItems: readonly DesktopTrayMenuItem[] = [];
  destroyed = false;
  private clickHandler: (() => void) | null = null;
  setToolTip(text: string): void { this.tooltip = text; }
  setContextMenu(items: readonly DesktopTrayMenuItem[]): void { this.menuItems = items; }
  onClick(handler: () => void): void { this.clickHandler = handler; }
  destroy(): void { this.destroyed = true; }
  simulateClick(): void { this.clickHandler?.(); }
  clickMenuItem(id: string): void {
    const item = this.menuItems.find((m) => m.id === id);
    if (!item || !item.onSelect) throw new Error(`Tray menu item "${id}" not found`);
    item.onSelect();
  }
}

function createFakeDesktopEnv(singleInstanceGranted = true) {
  let quitCount = 0;
  let dockShowCount = 0;
  const windows: FakeWindow[] = [];
  const trays: FakeTray[] = [];
  const notifications: Array<{
    title: string;
    body: string;
    onClick?: () => void;
  }> = [];

  let readyHandler: (() => void | Promise<void>) | null = null;
  let secondInstanceHandler: (() => void) | null = null;
  let activateHandler: (() => void) | null = null;
  let beforeQuitHandler: (() => void | Promise<void>) | null = null;
  let windowAllClosedHandler: (() => void) | null = null;

  const app: DesktopAppAdapter = {
    requestSingleInstanceLock: () => singleInstanceGranted,
    quit: () => {
      beforeQuitHandler?.();
      quitCount += 1;
    },
    showDock: () => {
      dockShowCount += 1;
    },
    onReady: (fn) => {
      readyHandler = fn;
    },
    onSecondInstance: (fn) => {
      secondInstanceHandler = fn;
    },
    onActivate: (fn) => {
      activateHandler = fn;
    },
    onBeforeQuit: (fn) => {
      beforeQuitHandler = fn;
    },
    onWindowAllClosed: (fn) => {
      windowAllClosedHandler = fn;
    },
  };

  const controller = new DesktopLifecycleController({
    app,
    notification: {
      show: (options) => {
        notifications.push(options);
      },
    },
    createMainWindow: async () => {
      const win = new FakeWindow();
      windows.push(win);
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
    windows,
    trays,
    notifications,
    getQuitCount: () => quitCount,
    getDockShowCount: () => dockShowCount,
    triggerReady: async () => {
      await readyHandler?.();
    },
    triggerSecondInstance: () => {
      secondInstanceHandler?.();
    },
    triggerActivate: () => {
      activateHandler?.();
    },
    triggerWindowAllClosed: () => {
      windowAllClosedHandler?.();
    },
  };
}

describe('DesktopLifecycleController', () => {
  it('quits immediately without creating window or tray when single-instance lock is denied', async () => {
    const env = createFakeDesktopEnv(false);
    const started = env.controller.start();

    expect(started).toBe(false);
    expect(env.getQuitCount()).toBe(1);
    await env.triggerReady();
    expect(env.windows).toHaveLength(0);
    expect(env.trays).toHaveLength(0);
  });

  it('hides window to tray on close click, restores on second-instance / tray / activate, and quits only on explicit quit', async () => {
    const env = createFakeDesktopEnv(true);
    expect(env.controller.start()).toBe(true);
    await env.triggerReady();

    expect(env.windows).toHaveLength(1);
    expect(env.trays).toHaveLength(1);
    const win = env.windows[0]!;
    const tray = env.trays[0]!;
    expect(tray.tooltip).toContain('Bots');

    // 1. Clicking window close button hides to tray instead of quitting
    const closeAttempt = win.simulateUserCloseClick();
    expect(closeAttempt.prevented).toBe(true);
    expect(win.visible).toBe(false);
    expect(win.hideCount).toBe(1);
    expect(env.getQuitCount()).toBe(0);

    // 2. window-all-closed does not quit background daemon
    env.triggerWindowAllClosed();
    expect(env.getQuitCount()).toBe(0);

    // 3. Second launch focuses and restores existing hidden/minimized window
    win.minimized = true;
    win.focused = false;
    env.triggerSecondInstance();
    expect(win.restoreCount).toBe(1);
    expect(win.visible).toBe(true);
    expect(win.focused).toBe(true);
    expect(env.getDockShowCount()).toBe(1);

    // 4. Hide again, then re-open via Tray menu "show-window"
    win.simulateUserCloseClick();
    expect(win.visible).toBe(false);
    tray.clickMenuItem('show-window');
    expect(win.visible).toBe(true);

    // 5. Hide again, then re-open via Tray icon click & macOS activate
    win.simulateUserCloseClick();
    tray.simulateClick();
    expect(win.visible).toBe(true);

    win.simulateUserCloseClick();
    env.triggerActivate();
    expect(win.visible).toBe(true);

    // 6. Explicit quit from Tray menu marks quitting and lets window close cleanly
    tray.clickMenuItem('quit-app');
    expect(env.getQuitCount()).toBe(1);
    const finalClose = win.simulateUserCloseClick();
    expect(finalClose.prevented).toBe(false);
    expect(win.destroyed).toBe(true);
  });

  it('quits cleanly instead of hanging headless if initial ready setup fails', async () => {
    let quitCount = 0;
    let readyFn: (() => void | Promise<void>) | null = null;
    const controller = new DesktopLifecycleController({
      app: {
        requestSingleInstanceLock: () => true,
        quit: () => {
          quitCount += 1;
        },
        onReady: (fn) => {
          readyFn = fn;
        },
        onSecondInstance: () => undefined,
        onActivate: () => undefined,
        onBeforeQuit: () => undefined,
        onWindowAllClosed: () => undefined,
      },
      onReadySetup: async () => {
        throw new Error('Disk unreadable');
      },
      createMainWindow: async () => new FakeWindow(),
      createTray: () => new FakeTray(),
    });

    controller.start();
    await readyFn!();
    expect(quitCount).toBe(1);
  });

  it('shows sanitized background notification on approval request, suppresses foreground/duplicates, and restores window on click', async () => {
    const env = createFakeDesktopEnv(true);
    expect(env.controller.start()).toBe(true);
    await env.triggerReady();

    const win = env.windows[0]!;
    expect(win.visible).toBe(true);
    expect(win.focused).toBe(true);

    // Foreground visible & focused window should NOT trigger duplicate OS notification.
    env.controller.notifyApprovalRequested({
      approvalId: 'approval-foreground',
      sessionId: 'bot-prime',
      toolName: 'shell',
      category: 'shell',
      summary: 'echo foreground',
    });
    expect(env.notifications).toHaveLength(0);

    win.simulateUserCloseClick();
    expect(win.visible).toBe(false);

    env.controller.notifyApprovalRequested({
      approvalId: 'approval-1',
      sessionId: 'bot-alpha',
      toolName: 'shell',
      category: 'shell',
      summary: 'rm -rf\n‮./dist',
    });
    // Duplicate approvalId should be deduplicated.
    env.controller.notifyApprovalRequested({
      approvalId: 'approval-1',
      sessionId: 'bot-alpha',
      toolName: 'shell',
      category: 'shell',
      summary: 'rm -rf ./dist',
    });
    env.controller.notifyApprovalRequested({
      approvalId: 'approval-2',
      sessionId: 'bot-beta',
      toolName: 'write_file',
      category: 'file_write',
      summary: 'write_file /tmp/out.txt',
    });
    env.controller.notifyApprovalRequested({
      approvalId: 'approval-3',
      sessionId: 'group-ops',
      toolName: 'create_issue',
      category: 'external_mcp',
      summary: 'create_issue ENG-42',
    });
    env.controller.notifyApprovalRequested({
      approvalId: 'approval-4',
      sessionId: 'bot-routine',
      toolName: 'memory_save',
      category: 'routine_write',
      summary: 'Save user memory',
    });

    expect(env.notifications).toHaveLength(4);
    expect(env.notifications[0]!.title).toBe('Approval required: Shell command');
    expect(env.notifications[0]!.body).toBe('rm -rf ./dist');
    expect(env.notifications[1]!.title).toBe('Approval required: File write');
    expect(env.notifications[1]!.body).toBe('write_file /tmp/out.txt');
    expect(env.notifications[2]!.title).toBe('Approval required: External tool');
    expect(env.notifications[2]!.body).toBe('create_issue ENG-42');
    expect(env.notifications[3]!.title).toBe('Approval required: Routine write');
    expect(env.notifications[3]!.body).toBe('Save user memory');

    env.notifications[2]!.onClick?.();
    await Promise.resolve();
    expect(win.visible).toBe(true);
    expect(win.focused).toBe(true);
    expect(win.navigatedSessionIds).toEqual(['group-ops']);
  });

  it('buffers pendingNavigateSessionId across cold-window recreation on approval notification click', async () => {
    const env = createFakeDesktopEnv(true);
    expect(env.controller.start()).toBe(true);
    await env.triggerReady();

    // Simulate a destroyed window so clicking the notification must cold-create a new window.
    const firstWin = env.windows[0]!;
    firstWin.destroyed = true;
    firstWin.visible = false;
    firstWin.focused = false;

    env.controller.notifyApprovalRequested({
      approvalId: 'approval-cold',
      sessionId: 'bot-ops',
      toolName: 'shell',
      category: 'shell',
      summary: 'npm test',
    });
    expect(env.notifications).toHaveLength(1);

    env.notifications[0]!.onClick?.();
    // Before the cold window finishes booting, the pending session is buffered for getRuntimeInfo().
    expect(env.controller.consumePendingNavigateSessionId()).toBe('bot-ops');
    // Consuming clears the pending slot so subsequent calls return null.
    expect(env.controller.consumePendingNavigateSessionId()).toBeNull();

    await Promise.resolve();
    expect(env.windows).toHaveLength(2);
    const coldWin = env.windows[1]!;
    expect(coldWin.visible).toBe(true);
    expect(coldWin.focused).toBe(true);
    // Because the renderer already consumed pendingNavigateSessionId, no duplicate IPC send occurs.
    expect(coldWin.navigatedSessionIds).toEqual([]);
  });

  it('tears down BrowserController on remoteUseEnabled=false transition and awaits close() in before-quit', async () => {
    const callbacks: {
      beforeQuit: (() => void | Promise<void>) | null;
      ready: (() => void | Promise<void>) | null;
      bridgeListener: ((snapshot: MachineBridgeSnapshot) => void) | null;
    } = {
      beforeQuit: null,
      ready: null,
      bridgeListener: null,
    };

    let remoteUseEnabled = true;
    let browserCloseCount = 0;
    let resolveDeferredClose: (() => void) | null = null;
    let deferNextClose = false;

    const makeSnapshot = (enabled: boolean): MachineBridgeSnapshot => ({
      status: 'connected',
      hostMode: 'desktop_host',
      remoteUseEnabled: enabled,
      machine: null,
    });

    const app: DesktopAppAdapter = {
      requestSingleInstanceLock: () => true,
      quit: () => {
        void callbacks.beforeQuit?.();
      },
      onReady: (fn) => {
        callbacks.ready = fn;
      },
      onSecondInstance: () => {},
      onActivate: () => {},
      onBeforeQuit: (fn) => {
        callbacks.beforeQuit = fn;
      },
      onWindowAllClosed: () => {},
    };

    const controller = new DesktopLifecycleController({
      app,
      machineBridge: {
        getSnapshot: () => makeSnapshot(remoteUseEnabled),
        subscribe: (listener) => {
          callbacks.bridgeListener = listener;
          return () => {
            callbacks.bridgeListener = null;
          };
        },
        setRemoteUseEnabled: (enabled) => {
          remoteUseEnabled = enabled;
          return true;
        },
        dispose: () => {},
      },
      browserController: {
        close: async () => {
          browserCloseCount += 1;
          if (deferNextClose) {
            await new Promise<void>((resolve) => {
              resolveDeferredClose = resolve;
            });
          }
        },
      },
      createMainWindow: async () => new FakeWindow(),
      createTray: () => new FakeTray(),
    });

    expect(controller.start()).toBe(true);
    await callbacks.ready?.();

    // Toggling remoteUseEnabled to false closes the browser immediately
    remoteUseEnabled = false;
    callbacks.bridgeListener?.(makeSnapshot(false));
    expect(browserCloseCount).toBe(1);

    // Electron before-quit awaits browserController.close() before settling
    deferNextClose = true;
    let beforeQuitSettled = false;
    const beforeQuitPromise = Promise.resolve(callbacks.beforeQuit?.()).then(
      () => {
        beforeQuitSettled = true;
      },
    );
    await Promise.resolve();
    expect(browserCloseCount).toBe(2);
    expect(beforeQuitSettled).toBe(false);

    resolveDeferredClose!();
    await beforeQuitPromise;
    expect(beforeQuitSettled).toBe(true);
  });

  it('shows sanitized, deduplicated routine alerts on notifyActivityNotified with foreground suppression and cold/warm deep-link', async () => {
    const env = createFakeDesktopEnv(true);
    expect(env.controller.start()).toBe(true);
    await env.triggerReady();

    const win = env.windows[0]!;
    // Foreground suppresses routine alerts
    env.controller.notifyActivityNotified({
      eventId: 'evt-fg',
      kind: 'routine_failed',
      routineName: 'Daily Digest',
      sessionId: 'bot-ops',
      summary: 'timeout',
    });
    expect(env.notifications).toHaveLength(0);

    win.simulateUserCloseClick();
    const longSummary = `${'A'.repeat(130)}\n‮secret`;
    env.controller.notifyActivityNotified({
      eventId: 'evt-1',
      kind: 'routine_failed',
      routineName: 'Daily Digest',
      sessionId: 'bot-ops',
      summary: longSummary,
    });
    // Dedupe same eventId
    env.controller.notifyActivityNotified({
      eventId: 'evt-1',
      kind: 'routine_failed',
      routineName: 'Daily Digest',
      sessionId: 'bot-ops',
      summary: 'duplicate',
    });
    env.controller.notifyActivityNotified({
      eventId: 'evt-2',
      kind: 'routine_auto_paused',
      routineName: 'Nightly Sync',
      summary: 'Paused after 5 consecutive failures',
    });

    expect(env.notifications).toHaveLength(2);
    expect(env.notifications[0]!.title).toBe('Routine failed: Daily Digest');
    expect(env.notifications[0]!.body.length).toBe(120);
    expect(env.notifications[0]!.body.endsWith('...')).toBe(true);
    expect(env.notifications[1]!.title).toBe('Routine paused: Nightly Sync');
    expect(env.notifications[1]!.body).toBe(
      'Paused after 5 consecutive failures',
    );

    // Warm click navigates to sessionId
    env.notifications[0]!.onClick?.();
    await Promise.resolve();
    expect(win.visible).toBe(true);
    expect(win.navigatedSessionIds).toEqual(['bot-ops']);

    // Cold click without sessionId recreates window without navigating
    win.destroyed = true;
    win.visible = false;
    env.notifications[1]!.onClick?.();
    expect(env.controller.consumePendingNavigateSessionId()).toBeNull();
    await Promise.resolve();
    expect(env.windows).toHaveLength(2);
    expect(env.windows[1]!.navigatedSessionIds).toEqual([]);
  });

  describe('Quick Capture lifecycle', () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    };

    function createQuickCaptureEnv(options?: {
      accelerator?: string;
      registerResult?: boolean;
      registerError?: Error;
      createQuickCaptureWindow?: () => Promise<DesktopWindowAdapter>;
    }) {
      const events: string[] = [];
      const mainWindows: FakeWindow[] = [];
      const quickCaptureWindows: FakeWindow[] = [];
      const trays: FakeTray[] = [];
      const registeredShortcuts = new Map<string, () => void>();
      const unregisteredShortcuts: string[] = [];
      let readyHandler: (() => void | Promise<void>) | null = null;
      let beforeQuitHandler: (() => void | Promise<void>) | null = null;

      const app: DesktopAppAdapter = {
        requestSingleInstanceLock: () => true,
        quit: () => void beforeQuitHandler?.(),
        onReady: (fn) => { readyHandler = fn; },
        onSecondInstance: () => {},
        onActivate: () => {},
        onBeforeQuit: (fn) => { beforeQuitHandler = fn; },
        onWindowAllClosed: () => {},
      };

      const globalShortcut: DesktopGlobalShortcutAdapter = {
        register: (accelerator, callback) => {
          if (options?.registerError) throw options.registerError;
          if (options?.registerResult === false) return false;
          registeredShortcuts.set(accelerator, callback);
          return true;
        },
        unregister: (accelerator) => {
          events.push(`shortcut:unregister:${accelerator}`);
          unregisteredShortcuts.push(accelerator);
          registeredShortcuts.delete(accelerator);
        },
      };

      const controller = new DesktopLifecycleController({
        app,
        quickCaptureAccelerator: options?.accelerator,
        globalShortcut,
        createMainWindow: async () => {
          const win = new FakeWindow();
          mainWindows.push(win);
          return win;
        },
        createQuickCaptureWindow:
          options?.createQuickCaptureWindow ??
          (async () => {
            const win = new FakeWindow();
            win.visible = false;
            win.focused = false;
            quickCaptureWindows.push(win);
            return win;
          }),
        createTray: () => {
          const tray = new FakeTray();
          trays.push(tray);
          return tray;
        },
        browserController: { close: async () => { events.push('browser:close'); } },
      });

      return {
        controller, events, mainWindows, quickCaptureWindows, trays,
        registeredShortcuts, unregisteredShortcuts,
        triggerReady: async () => readyHandler?.(),
        triggerBeforeQuit: async () => beforeQuitHandler?.(),
        triggerShortcut: (acc = options?.accelerator ?? 'CommandOrControl+Shift+Space') => {
          const cb = registeredShortcuts.get(acc);
          if (!cb) throw new Error(`Shortcut "${acc}" is not registered`);
          cb();
        },
      };
    }

    it('creates Quick Capture lazily on first summon only, keeping mainWindow as firstWindow()', async () => {
      const env = createQuickCaptureEnv();
      expect(env.controller.start()).toBe(true);
      await env.triggerReady();
      expect(env.mainWindows).toHaveLength(1);
      expect(env.quickCaptureWindows).toHaveLength(0);
      expect(env.controller.getQuickCaptureWindow()).toBeNull();
      expect(env.registeredShortcuts.has('CommandOrControl+Shift+Space')).toBe(true);

      const qcItem = env.trays[0]!.menuItems.find((i) => i.id === 'quick-capture');
      expect(qcItem?.label).toContain('Quick Capture');
      expect(qcItem?.label).toContain('CommandOrControl+Shift+Space');

      const shown = await env.controller.toggleQuickCapture();
      expect(env.quickCaptureWindows).toHaveLength(1);
      expect(shown).toBe(env.quickCaptureWindows[0]);
      expect(env.controller.getQuickCaptureWindow()).toBe(shown);
      expect(env.quickCaptureWindows[0]!.visible).toBe(true);
      expect(env.quickCaptureWindows[0]!.focused).toBe(true);
      expect(env.quickCaptureWindows[0]!.repositionCount).toBe(1);
    });

    it('reuses in-flight creation promise and destroys late window if quitting mid-creation', async () => {
      let createCalls = 0;
      let resolveWindow: ((win: DesktopWindowAdapter) => void) | null = null;
      const env = createQuickCaptureEnv({
        createQuickCaptureWindow: () => {
          createCalls += 1;
          return new Promise<DesktopWindowAdapter>((resolve) => { resolveWindow = resolve; });
        },
      });
      env.controller.start();
      await env.triggerReady();

      const first = env.controller.showOrCreateQuickCapture();
      const second = env.controller.toggleQuickCapture();
      expect(createCalls).toBe(1);

      const quitPromise = env.triggerBeforeQuit();
      const lateWin = new FakeWindow();
      lateWin.visible = false;
      resolveWindow!(lateWin);

      const [res1, res2] = await Promise.all([first, second]);
      await quitPromise;
      expect(res1).toBeNull();
      expect(res2).toBeNull();
      expect(lateWin.showCount).toBe(0);
      expect(lateWin.destroyCount).toBe(1);
      expect(env.controller.getQuickCaptureWindow()).toBeNull();
    });

    it('hides on blur only when unsuppressed, emits QUICK_CAPTURE_HIDDEN on every hide path, and resets suppression', async () => {
      const env = createQuickCaptureEnv();
      env.controller.start();
      await env.triggerReady();

      const qc = (await env.controller.showOrCreateQuickCapture()) as FakeWindow;
      env.controller.setQuickCaptureInteractionState({ suppressBlurHide: true });
      qc.simulateBlur();
      expect(qc.visible).toBe(true);
      expect(qc.quickCaptureHiddenCount).toBe(0);

      env.controller.setQuickCaptureInteractionState({ suppressBlurHide: false });
      qc.simulateBlur();
      expect(qc.visible).toBe(false);
      expect(qc.quickCaptureHiddenCount).toBe(1);

      await env.controller.showOrCreateQuickCapture();
      expect(qc.repositionCount).toBe(2);
      env.controller.setQuickCaptureInteractionState({ suppressBlurHide: true });
      env.controller.hideQuickCapture();
      expect(qc.visible).toBe(false);
      expect(qc.quickCaptureHiddenCount).toBe(2);

      await env.controller.showOrCreateQuickCapture();
      qc.simulateBlur();
      expect(qc.visible).toBe(false);
      expect(qc.quickCaptureHiddenCount).toBe(3);

      await env.controller.showOrCreateQuickCapture();
      env.triggerShortcut();
      await flushMicrotasks();
      expect(qc.visible).toBe(false);
      expect(qc.quickCaptureHiddenCount).toBe(4);

      await env.controller.showOrCreateQuickCapture();
      expect(qc.simulateUserCloseClick().prevented).toBe(true);
      expect(qc.visible).toBe(false);
      expect(qc.destroyed).toBe(false);
      expect(qc.quickCaptureHiddenCount).toBe(5);
    });

    it('fans out SESSION_CLEARED and token-free SESSION_UPDATED to both alive windows', async () => {
      const env = createQuickCaptureEnv();
      env.controller.start();
      await env.triggerReady();
      const main = env.mainWindows[0]!;
      const qc = (await env.controller.showOrCreateQuickCapture()) as FakeWindow;

      env.controller.notifySessionUpdated();
      env.controller.notifySessionCleared();
      expect(main.sessionUpdatedCount).toBe(1);
      expect(qc.sessionUpdatedCount).toBe(1);
      expect(main.sessionClearedCount).toBe(1);
      expect(qc.sessionClearedCount).toBe(1);

      qc.destroy();
      env.controller.notifySessionUpdated();
      env.controller.notifySessionCleared();
      expect(main.sessionUpdatedCount).toBe(2);
      expect(qc.sessionUpdatedCount).toBe(1);
      expect(main.sessionClearedCount).toBe(2);
      expect(qc.sessionClearedCount).toBe(1);
    });

    it('degrades gracefully when globalShortcut.register() returns false or throws', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        for (const opts of [
          { registerResult: false },
          { registerError: new Error('OS rejected hotkey') },
        ]) {
          warnSpy.mockClear();
          const env = createQuickCaptureEnv(opts);
          expect(env.controller.start()).toBe(true);
          await env.triggerReady();
          expect(warnSpy).toHaveBeenCalled();
          const item = env.trays[0]!.menuItems.find((i) => i.id === 'quick-capture');
          expect(item?.label).toContain('unavailable');
          item?.onSelect?.();
          await flushMicrotasks();
          expect(env.quickCaptureWindows).toHaveLength(1);
          expect(env.quickCaptureWindows[0]!.visible).toBe(true);
        }
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('unregisters shortcut and destroys quickCaptureWindow before existing teardown on before-quit', async () => {
      const env = createQuickCaptureEnv({ accelerator: 'Alt+Space' });
      env.controller.start();
      await env.triggerReady();
      const qc = (await env.controller.showOrCreateQuickCapture()) as FakeWindow;
      const origDestroy = qc.destroy.bind(qc);
      qc.destroy = () => { env.events.push('qc:destroy'); origDestroy(); };

      await env.triggerBeforeQuit();
      expect(env.unregisteredShortcuts).toEqual(['Alt+Space']);
      expect(qc.destroyCount).toBe(1);
      expect(env.controller.getQuickCaptureWindow()).toBeNull();
      expect(env.events).toEqual(['shortcut:unregister:Alt+Space', 'qc:destroy', 'browser:close']);
    });
  });
});

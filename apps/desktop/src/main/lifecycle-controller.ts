import type {
  MachineBridgeSnapshot,
  MachineBridgeStatus,
} from './machine-bridge-client.js';

export interface DesktopWindowAdapter {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
  show(): void;
  hide(): void;
  restore(): void;
  focus(): void;
  onClose(handler: (event: { preventDefault: () => void }) => void): void;
  onClosed(handler: () => void): void;
  sendSessionCleared?(): void;
}

export interface DesktopTrayMenuItem {
  readonly id: string;
  readonly label?: string;
  readonly type?: 'normal' | 'separator' | 'checkbox';
  readonly checked?: boolean;
  readonly enabled?: boolean;
  readonly onSelect?: () => void;
}

export interface DesktopTrayAdapter {
  setToolTip(text: string): void;
  setContextMenu(items: readonly DesktopTrayMenuItem[]): void;
  onClick(handler: () => void): void;
  destroy(): void;
}

export interface DesktopAppAdapter {
  requestSingleInstanceLock(): boolean;
  quit(): void;
  showDock?(): void;
  onReady(handler: () => void | Promise<void>): void;
  onSecondInstance(handler: () => void): void;
  onActivate(handler: () => void): void;
  onBeforeQuit(handler: () => void): void;
  onWindowAllClosed(handler: () => void): void;
}

export interface MachineBridgeControllerLike {
  getSnapshot(): MachineBridgeSnapshot;
  subscribe(listener: (snapshot: MachineBridgeSnapshot) => void): () => void;
  setRemoteUseEnabled(enabled: boolean): boolean;
  dispose(): void;
}

export interface DesktopLifecycleControllerOptions {
  readonly app: DesktopAppAdapter;
  readonly onReadySetup?: () => void | Promise<void>;
  readonly createMainWindow: () => Promise<DesktopWindowAdapter>;
  readonly createTray: () => DesktopTrayAdapter;
  readonly machineBridge?: MachineBridgeControllerLike;
}

function formatBridgeStatusLabel(status: MachineBridgeStatus): string {
  switch (status) {
    case 'connected':
      return 'Bots Desktop — Connected';
    case 'connecting':
      return 'Bots Desktop — Connecting…';
    case 'reconnecting':
      return 'Bots Desktop — Reconnecting…';
    case 'stopped':
      return 'Bots Desktop — Sign in required';
  }
}

export class DesktopLifecycleController {
  private readonly app: DesktopAppAdapter;
  private readonly onReadySetup?: () => void | Promise<void>;
  private readonly createMainWindow: () => Promise<DesktopWindowAdapter>;
  private readonly createTray: () => DesktopTrayAdapter;
  private readonly machineBridge?: MachineBridgeControllerLike;
  private mainWindow: DesktopWindowAdapter | null = null;
  private windowCreationPromise: Promise<DesktopWindowAdapter> | null = null;
  private tray: DesktopTrayAdapter | null = null;
  private unsubscribeBridge: (() => void) | null = null;
  private isQuitting = false;

  constructor(options: DesktopLifecycleControllerOptions) {
    this.app = options.app;
    this.onReadySetup = options.onReadySetup;
    this.createMainWindow = options.createMainWindow;
    this.createTray = options.createTray;
    this.machineBridge = options.machineBridge;
  }

  start(): boolean {
    const lockGranted = this.app.requestSingleInstanceLock();
    if (!lockGranted) {
      this.app.quit();
      return false;
    }

    this.app.onBeforeQuit(() => {
      this.isQuitting = true;
      this.unsubscribeBridge?.();
      this.unsubscribeBridge = null;
      this.machineBridge?.dispose();
      this.tray?.destroy();
      this.tray = null;
    });

    this.app.onWindowAllClosed(() => {
      // Keep the desktop host resident in the system tray when windows close.
    });

    this.app.onSecondInstance(() => {
      void this.showOrCreateMainWindow().catch((error) => {
        console.error('Failed to restore main window on second instance:', error);
      });
    });

    this.app.onActivate(() => {
      void this.showOrCreateMainWindow().catch((error) => {
        console.error('Failed to restore main window on activate:', error);
      });
    });

    this.app.onReady(async () => {
      try {
        await this.onReadySetup?.();
        this.initializeTray();
        await this.ensureMainWindow();
      } catch (error) {
        console.error('Fatal desktop startup failure:', error);
        this.requestQuit();
      }
    });

    return true;
  }

  requestQuit(): void {
    this.isQuitting = true;
    this.app.quit();
  }

  notifySessionCleared(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.sendSessionCleared?.();
    }
  }

  async showOrCreateMainWindow(): Promise<DesktopWindowAdapter> {
    this.app.showDock?.();
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.revealAndFocusWindow(this.mainWindow);
      return this.mainWindow;
    }

    const win = await this.ensureMainWindow();
    this.revealAndFocusWindow(win);
    return win;
  }

  private revealAndFocusWindow(win: DesktopWindowAdapter): void {
    if (win.isMinimized()) {
      win.restore();
    }
    if (!win.isVisible()) {
      win.show();
    }
    win.focus();
  }

  private initializeTray(): void {
    const tray = this.createTray();
    tray.setToolTip('Bots Desktop');
    this.tray = tray;
    this.updateTrayMenu();
    if (this.machineBridge) {
      this.unsubscribeBridge = this.machineBridge.subscribe(() => {
        this.updateTrayMenu();
      });
    }
    tray.onClick(() => {
      void this.showOrCreateMainWindow().catch((error) => {
        console.error('Failed to open main window from tray click:', error);
      });
    });
  }

  private updateTrayMenu(): void {
    if (!this.tray) {
      return;
    }
    const snapshot = this.machineBridge?.getSnapshot();
    const statusLabel = snapshot
      ? formatBridgeStatusLabel(snapshot.status)
      : 'Bots Desktop — Running';

    const items: DesktopTrayMenuItem[] = [
      {
        id: 'status',
        label: statusLabel,
        enabled: false,
      },
      ...(this.machineBridge && snapshot
        ? [
            {
              id: 'remote-use',
              label: 'Allow Remote Use',
              type: 'checkbox' as const,
              checked: snapshot.remoteUseEnabled,
              enabled: snapshot.status === 'connected',
              onSelect: () => {
                const latest = this.machineBridge?.getSnapshot();
                if (latest) {
                  this.machineBridge?.setRemoteUseEnabled(
                    !latest.remoteUseEnabled,
                  );
                }
              },
            },
          ]
        : []),
      {
        id: 'separator-main',
        type: 'separator',
      },
      {
        id: 'show-window',
        label: 'Open Bots',
        onSelect: () => {
          void this.showOrCreateMainWindow().catch((error) => {
            console.error('Failed to open main window from tray menu:', error);
          });
        },
      },
      {
        id: 'quit-app',
        label: 'Quit Bots',
        onSelect: () => {
          this.requestQuit();
        },
      },
    ];
    this.tray.setContextMenu(items);
  }

  private async ensureMainWindow(): Promise<DesktopWindowAdapter> {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      return this.mainWindow;
    }
    if (this.windowCreationPromise) {
      return this.windowCreationPromise;
    }

    const pending = this.createMainWindow().then((win) => {
      this.attachWindowListeners(win);
      this.mainWindow = win;
      return win;
    });
    this.windowCreationPromise = pending;

    try {
      return await pending;
    } finally {
      if (this.windowCreationPromise === pending) {
        this.windowCreationPromise = null;
      }
    }
  }

  private attachWindowListeners(win: DesktopWindowAdapter): void {
    win.onClose((event) => {
      if (!this.isQuitting) {
        event.preventDefault();
        win.hide();
      }
    });

    win.onClosed(() => {
      if (this.mainWindow === win) {
        this.mainWindow = null;
      }
    });
  }
}

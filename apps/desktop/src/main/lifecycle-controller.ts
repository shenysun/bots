import type {
  MachineActivityNotifiedFrame,
  MachineApprovalRequestedFrame,
} from '@bots/protocol';
import type {
  MachineBridgeSnapshot,
  MachineBridgeStatus,
} from './machine-bridge-client.js';

export interface DesktopWindowAdapter {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
  isFocused?(): boolean;
  show(): void;
  hide(): void;
  restore(): void;
  focus(): void;
  destroy?(): void;
  onClose(handler: (event: { preventDefault: () => void }) => void): void;
  onClosed(handler: () => void): void;
  onBlur?(handler: () => void): void;
  sendQuickCaptureHidden?(): void;
  sendSessionCleared?(): void;
  sendSessionUpdated?(): void;
  sendNavigateSession?(sessionId: string): void;
  repositionToCursorDisplay?(): void;
}

export interface DesktopGlobalShortcutAdapter {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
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
  onBeforeQuit(handler: () => void | Promise<void>): void;
  onWindowAllClosed(handler: () => void): void;
}

export interface MachineBridgeControllerLike {
  getSnapshot(): MachineBridgeSnapshot;
  subscribe(listener: (snapshot: MachineBridgeSnapshot) => void): () => void;
  setRemoteUseEnabled(enabled: boolean): boolean;
  dispose(): void;
}

export interface DesktopNotificationAdapter {
  show(options: {
    readonly title: string;
    readonly body: string;
    readonly onClick?: () => void;
  }): void;
}

export interface BrowserControllerLike {
  close(): Promise<void>;
}

export interface DesktopLifecycleControllerOptions {
  readonly app: DesktopAppAdapter;
  readonly onReadySetup?: () => void | Promise<void>;
  readonly createMainWindow: () => Promise<DesktopWindowAdapter>;
  readonly createQuickCaptureWindow?: () => Promise<DesktopWindowAdapter>;
  readonly createTray: () => DesktopTrayAdapter;
  readonly globalShortcut?: DesktopGlobalShortcutAdapter;
  readonly quickCaptureAccelerator?: string;
  readonly machineBridge?: MachineBridgeControllerLike;
  readonly browserController?: BrowserControllerLike;
  readonly notification?: DesktopNotificationAdapter;
}

const DEFAULT_QUICK_CAPTURE_ACCELERATOR = 'CommandOrControl+Shift+Space';

const MAX_NOTIFICATION_BODY_CHARS = 120;
const MAX_SEEN_ALERT_IDS = 200;
const NOTIFICATION_CONTROL_AND_BIDI_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F‎‏‪-‮⁦-⁩]/g;

function sanitizeNotificationBody(raw: string): string {
  const cleaned = raw
    .replace(NOTIFICATION_CONTROL_AND_BIDI_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= MAX_NOTIFICATION_BODY_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_NOTIFICATION_BODY_CHARS - 3)}...`;
}

function formatApprovalNotificationTitle(
  category: MachineApprovalRequestedFrame['category'],
): string {
  switch (category) {
    case 'shell':
      return 'Approval required: Shell command';
    case 'file_write':
      return 'Approval required: File write';
    case 'external_mcp':
      return 'Approval required: External tool';
    case 'browser_action':
      return 'Approval required: Browser action';
    case 'human_handoff':
      return 'Human handoff required';
    case 'routine_write':
      return 'Approval required: Routine write';
  }
}

function formatActivityNotificationTitle(
  frame: Pick<MachineActivityNotifiedFrame, 'kind' | 'routineName'>,
): string {
  switch (frame.kind) {
    case 'routine_failed':
      return `Routine failed: ${frame.routineName}`;
    case 'routine_auto_paused':
      return `Routine paused: ${frame.routineName}`;
  }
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
  private readonly createQuickCaptureWindow?: () => Promise<DesktopWindowAdapter>;
  private readonly createTray: () => DesktopTrayAdapter;
  private readonly globalShortcut?: DesktopGlobalShortcutAdapter;
  private readonly quickCaptureAccelerator: string;
  private readonly machineBridge?: MachineBridgeControllerLike;
  private readonly browserController?: BrowserControllerLike;
  private readonly notification?: DesktopNotificationAdapter;
  private mainWindow: DesktopWindowAdapter | null = null;
  private windowCreationPromise: Promise<DesktopWindowAdapter> | null = null;
  private quickCaptureWindow: DesktopWindowAdapter | null = null;
  private quickCaptureCreationPromise: Promise<DesktopWindowAdapter | null> | null =
    null;
  private quickCaptureGeneration = 0;
  private quickCaptureSuppressBlurHide = false;
  private quickCaptureShortcutRegistered = false;
  private tray: DesktopTrayAdapter | null = null;
  private unsubscribeBridge: (() => void) | null = null;
  private lastRemoteUseEnabled: boolean | null = null;
  private isQuitting = false;
  private pendingNavigateSessionId: string | null = null;
  private readonly notifiedAlertKeys = new Set<string>();

  constructor(options: DesktopLifecycleControllerOptions) {
    this.app = options.app;
    this.onReadySetup = options.onReadySetup;
    this.createMainWindow = options.createMainWindow;
    this.createQuickCaptureWindow = options.createQuickCaptureWindow;
    this.createTray = options.createTray;
    this.globalShortcut = options.globalShortcut;
    this.quickCaptureAccelerator =
      options.quickCaptureAccelerator ?? DEFAULT_QUICK_CAPTURE_ACCELERATOR;
    this.machineBridge = options.machineBridge;
    this.browserController = options.browserController;
    this.notification = options.notification;
  }

  start(): boolean {
    const lockGranted = this.app.requestSingleInstanceLock();
    if (!lockGranted) {
      this.app.quit();
      return false;
    }

    this.app.onBeforeQuit(async () => {
      this.isQuitting = true;
      this.quickCaptureGeneration += 1;
      if (this.quickCaptureShortcutRegistered) {
        this.quickCaptureShortcutRegistered = false;
        this.globalShortcut?.unregister(this.quickCaptureAccelerator);
      }
      if (this.quickCaptureWindow && !this.quickCaptureWindow.isDestroyed()) {
        const win = this.quickCaptureWindow;
        this.quickCaptureWindow = null;
        this.quickCaptureSuppressBlurHide = false;
        win.destroy?.();
      }
      this.unsubscribeBridge?.();
      this.unsubscribeBridge = null;
      this.machineBridge?.dispose();
      this.tray?.destroy();
      this.tray = null;
      await this.browserController?.close();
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
        this.registerQuickCaptureShortcut();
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

  consumePendingNavigateSessionId(): string | null {
    const target = this.pendingNavigateSessionId;
    this.pendingNavigateSessionId = null;
    return target;
  }

  notifySessionCleared(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.sendSessionCleared?.();
    this.getQuickCaptureWindow()?.sendSessionCleared?.();
  }

  notifySessionUpdated(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.sendSessionUpdated?.();
    this.getQuickCaptureWindow()?.sendSessionUpdated?.();
  }

  getQuickCaptureWindow(): DesktopWindowAdapter | null {
    return this.quickCaptureWindow && !this.quickCaptureWindow.isDestroyed()
      ? this.quickCaptureWindow
      : null;
  }

  setQuickCaptureInteractionState(state: { suppressBlurHide: boolean }): void {
    this.quickCaptureSuppressBlurHide = state.suppressBlurHide;
  }

  async toggleQuickCapture(): Promise<DesktopWindowAdapter | null> {
    if (this.isQuitting || !this.createQuickCaptureWindow) return null;
    if (this.getQuickCaptureWindow()?.isVisible()) {
      this.hideQuickCapture();
      return null;
    }
    return this.showOrCreateQuickCapture();
  }

  async showOrCreateQuickCapture(): Promise<DesktopWindowAdapter | null> {
    if (this.isQuitting || !this.createQuickCaptureWindow) return null;
    const win = await this.ensureQuickCaptureWindow();
    if (!win || win.isDestroyed() || this.isQuitting) return null;
    win.repositionToCursorDisplay?.();
    this.revealAndFocusWindow(win);
    return win;
  }

  hideQuickCapture(): void {
    this.quickCaptureSuppressBlurHide = false;
    const win = this.getQuickCaptureWindow();
    if (!win) return;
    win.hide();
    win.sendQuickCaptureHidden?.();
  }

  notifyApprovalRequested(
    frame: Pick<
      MachineApprovalRequestedFrame,
      'approvalId' | 'sessionId' | 'toolName' | 'category' | 'summary'
    >,
  ): void {
    this.notifyAlert({
      dedupeKey: `approval:${frame.approvalId}`,
      title: formatApprovalNotificationTitle(frame.category),
      body: frame.summary,
      sessionId: frame.sessionId,
      errorLabel: 'approval notification',
    });
  }

  notifyActivityNotified(
    frame: Pick<
      MachineActivityNotifiedFrame,
      'eventId' | 'kind' | 'routineName' | 'sessionId' | 'summary'
    >,
  ): void {
    this.notifyAlert({
      dedupeKey: `activity:${frame.eventId}`,
      title: formatActivityNotificationTitle(frame),
      body: frame.summary,
      sessionId: frame.sessionId,
      errorLabel: 'activity notification',
    });
  }

  private notifyAlert(alert: {
    readonly dedupeKey: string;
    readonly title: string;
    readonly body: string;
    readonly sessionId?: string;
    readonly errorLabel: string;
  }): void {
    if (!this.notification || this.isMainWindowForeground()) {
      return;
    }
    if (this.notifiedAlertKeys.has(alert.dedupeKey)) {
      return;
    }
    this.rememberNotifiedAlertKey(alert.dedupeKey);

    this.notification.show({
      title: alert.title,
      body: sanitizeNotificationBody(alert.body),
      onClick: () => {
        const isCold = !this.mainWindow || this.mainWindow.isDestroyed();
        if (alert.sessionId && isCold) {
          this.pendingNavigateSessionId = alert.sessionId;
        }
        void this.showOrCreateMainWindow()
          .then((win) => {
            if (!alert.sessionId || win.isDestroyed()) {
              return;
            }
            if (!isCold || this.pendingNavigateSessionId === alert.sessionId) {
              win.sendNavigateSession?.(alert.sessionId);
            }
          })
          .catch((error) => {
            console.error(
              `Failed to open main window from ${alert.errorLabel}:`,
              error,
            );
          });
      },
    });
  }

  private isMainWindowForeground(): boolean {
    const win = this.mainWindow;
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) {
      return false;
    }
    return win.isFocused?.() ?? true;
  }

  private rememberNotifiedAlertKey(key: string): void {
    this.notifiedAlertKeys.add(key);
    if (this.notifiedAlertKeys.size > MAX_SEEN_ALERT_IDS) {
      const oldest = this.notifiedAlertKeys.values().next().value;
      if (oldest !== undefined) {
        this.notifiedAlertKeys.delete(oldest);
      }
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
      this.lastRemoteUseEnabled =
        this.machineBridge.getSnapshot().remoteUseEnabled;
      this.unsubscribeBridge = this.machineBridge.subscribe((snapshot) => {
        if (this.lastRemoteUseEnabled && !snapshot.remoteUseEnabled) {
          void this.browserController?.close();
        }
        this.lastRemoteUseEnabled = snapshot.remoteUseEnabled;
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
    if (!this.tray) return;
    const snapshot = this.machineBridge?.getSnapshot();
    const statusLabel = snapshot ? formatBridgeStatusLabel(snapshot.status) : 'Bots Desktop — Running';
    const items: DesktopTrayMenuItem[] = [
      { id: 'status', label: statusLabel, enabled: false },
      ...(this.machineBridge && snapshot
        ? [{
            id: 'remote-use',
            label: 'Allow Remote Use',
            type: 'checkbox' as const,
            checked: snapshot.remoteUseEnabled,
            enabled: snapshot.status === 'connected',
            onSelect: () => {
              const latest = this.machineBridge?.getSnapshot();
              if (latest) this.machineBridge?.setRemoteUseEnabled(!latest.remoteUseEnabled);
            },
          }]
        : []),
      { id: 'separator-main', type: 'separator' },
      {
        id: 'show-window',
        label: 'Open Bots',
        onSelect: () => {
          void this.showOrCreateMainWindow().catch((error) => {
            console.error('Failed to open main window from tray menu:', error);
          });
        },
      },
      ...(this.createQuickCaptureWindow
        ? [{
            id: 'quick-capture',
            label: this.formatQuickCaptureMenuLabel(),
            onSelect: () => {
              void this.toggleQuickCapture().catch((error) => {
                console.error('Failed to toggle Quick Capture from tray menu:', error);
              });
            },
          }]
        : []),
      { id: 'quit-app', label: 'Quit Bots', onSelect: () => this.requestQuit() },
    ];
    this.tray.setContextMenu(items);
  }

  private async ensureMainWindow(): Promise<DesktopWindowAdapter> {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) return this.mainWindow;
    if (this.windowCreationPromise) return this.windowCreationPromise;
    const pending = this.createMainWindow().then((win) => {
      this.attachWindowListeners(win);
      this.mainWindow = win;
      return win;
    });
    this.windowCreationPromise = pending;
    try { return await pending; } finally {
      if (this.windowCreationPromise === pending) this.windowCreationPromise = null;
    }
  }

  private attachWindowListeners(win: DesktopWindowAdapter): void {
    win.onClose((event) => {
      if (!this.isQuitting) { event.preventDefault(); win.hide(); }
    });
    win.onClosed(() => { if (this.mainWindow === win) this.mainWindow = null; });
  }

  private registerQuickCaptureShortcut(): void {
    if (!this.globalShortcut || !this.createQuickCaptureWindow) return;
    try {
      const ok = this.globalShortcut.register(this.quickCaptureAccelerator, () => {
        void this.toggleQuickCapture().catch((error) => {
          console.error('Failed to toggle Quick Capture from global shortcut:', error);
        });
      });
      this.quickCaptureShortcutRegistered = ok;
      if (!ok) {
        console.warn(`Global shortcut "${this.quickCaptureAccelerator}" could not be registered; Quick Capture remains available from the tray menu.`);
      }
    } catch (error) {
      this.quickCaptureShortcutRegistered = false;
      console.warn(`Failed to register global shortcut "${this.quickCaptureAccelerator}"; Quick Capture remains available from the tray menu.`, error);
    }
  }

  private formatQuickCaptureMenuLabel(): string {
    if (!this.globalShortcut) return 'Quick Capture';
    return this.quickCaptureShortcutRegistered
      ? `Quick Capture (${this.quickCaptureAccelerator})`
      : 'Quick Capture (shortcut unavailable)';
  }

  private async ensureQuickCaptureWindow(): Promise<DesktopWindowAdapter | null> {
    if (this.isQuitting || !this.createQuickCaptureWindow) return null;
    const existing = this.getQuickCaptureWindow();
    if (existing) return existing;
    if (this.quickCaptureCreationPromise) return this.quickCaptureCreationPromise;

    const generation = this.quickCaptureGeneration;
    const pending = this.createQuickCaptureWindow().then((win) => {
      if (this.isQuitting || generation !== this.quickCaptureGeneration) {
        if (!win.isDestroyed()) win.destroy?.();
        return null;
      }
      if (win.isDestroyed()) return null;
      this.attachQuickCaptureWindowListeners(win);
      this.quickCaptureWindow = win;
      return win;
    });
    this.quickCaptureCreationPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.quickCaptureCreationPromise === pending) this.quickCaptureCreationPromise = null;
    }
  }

  private attachQuickCaptureWindowListeners(win: DesktopWindowAdapter): void {
    win.onClose((event) => {
      if (!this.isQuitting) {
        event.preventDefault();
        this.hideQuickCapture();
      }
    });
    win.onBlur?.(() => {
      if (!this.isQuitting && !this.quickCaptureSuppressBlurHide) this.hideQuickCapture();
    });
    win.onClosed(() => {
      if (this.quickCaptureWindow === win) {
        this.quickCaptureWindow = null;
        this.quickCaptureSuppressBlurHide = false;
      }
    });
  }
}

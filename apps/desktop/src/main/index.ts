import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  clipboard,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  nativeImage,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  type MenuItemConstructorOptions,
} from 'electron';
import type { DesktopHostMode } from '@bots/protocol';
import { DESKTOP_IPC_CHANNELS } from '../shared/ipc.js';
import { captureCursorDisplayScreen, readClipboardImage } from './capture.js';
import { DesktopCredentialStore } from './credential-store.js';
import { BrowserController } from './executor/browser-controller.js';
import {
  applyUserDataDirOverride,
  BROWSER_WINDOW_SECURITY_PREFERENCES,
  resolveDesktopServerEndpoints,
  resolveRendererDevUrl,
} from './desktop-config.js';
import {
  isTrustedRendererUrl,
  registerDesktopIpcHandlers,
} from './ipc-handlers.js';
import { createDesktopPermissionRequestHandler } from './permissions.js';
import {
  DesktopLifecycleController,
  type DesktopAppAdapter,
  type DesktopNotificationAdapter,
  type DesktopTrayAdapter,
  type DesktopTrayMenuItem,
  type DesktopWindowAdapter,
} from './lifecycle-controller.js';
import { MachineBridgeClient } from './machine-bridge-client.js';
import { createDesktopTrashItemHandler } from './trash-handler.js';
import { createTrayIconPngBuffer } from './tray-icon.js';

const MAIN_DIR = dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = join(MAIN_DIR, '../preload/index.cjs');
const RENDERER_INDEX_PATH = join(MAIN_DIR, '../renderer/index.html');
const TRUSTED_RENDERER_FILE_URL = pathToFileURL(RENDERER_INDEX_PATH).href;
const BEFORE_QUIT_TEARDOWN_TIMEOUT_MS = 5_000;
const QUICK_CAPTURE_HASH = 'quick-capture';
const QUICK_CAPTURE_WIDTH = 560;
const QUICK_CAPTURE_HEIGHT = 260;

function createElectronAppAdapter(): DesktopAppAdapter {
  return {
    requestSingleInstanceLock: () => app.requestSingleInstanceLock(),
    quit: () => app.quit(),
    showDock: () => {
      if (process.platform === 'darwin' && app.dock) {
        void app.dock.show();
      }
    },
    onReady: (handler) => {
      void app
        .whenReady()
        .then(() => handler())
        .catch((error) => {
          console.error('Electron ready handler failed:', error);
          app.quit();
        });
    },
    onSecondInstance: (handler) => {
      app.on('second-instance', () => handler());
    },
    onActivate: (handler) => {
      app.on('activate', () => handler());
    },
    onBeforeQuit: (handler) => {
      let isQuitting = false;
      app.on('before-quit', (event) => {
        if (isQuitting) {
          return;
        }
        isQuitting = true;
        event.preventDefault();
        let timer: ReturnType<typeof setTimeout> | null = null;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, BEFORE_QUIT_TEARDOWN_TIMEOUT_MS);
        });
        void Promise.race([
          Promise.resolve()
            .then(() => handler())
            .catch((error) => {
              console.error('Desktop before-quit teardown failed:', error);
            }),
          timeout,
        ]).finally(() => {
          if (timer !== null) {
            clearTimeout(timer);
          }
          app.quit();
        });
      });
    },
    onWindowAllClosed: (handler) => {
      app.on('window-all-closed', () => handler());
    },
  };
}

function toElectronMenuTemplate(
  items: readonly DesktopTrayMenuItem[],
): MenuItemConstructorOptions[] {
  return items.map((item) =>
    item.type === 'separator'
      ? { id: item.id, type: 'separator' }
      : {
          id: item.id,
          label: item.label ?? item.id,
          type: item.type ?? 'normal',
          ...(item.type === 'checkbox'
            ? { checked: item.checked ?? false }
            : {}),
          enabled: item.enabled ?? true,
          click: item.onSelect ? () => item.onSelect?.() : undefined,
        },
  );
}

function createElectronTrayAdapter(): DesktopTrayAdapter {
  const icon = nativeImage.createFromBuffer(createTrayIconPngBuffer(16));
  const tray = new Tray(icon);
  const exposeTrayMenu = process.env.BOTS_TEST_EXPOSE_TRAY_MENU === '1';

  return {
    setToolTip: (text) => tray.setToolTip(text),
    setContextMenu: (items) => {
      const menu = Menu.buildFromTemplate(toElectronMenuTemplate(items));
      // Expose main-process tray menu ref only when E2E explicitly opts in.
      if (exposeTrayMenu) {
        (globalThis as { __botsTrayMenu?: Menu }).__botsTrayMenu = menu;
      }
      tray.setContextMenu(menu);
    },
    onClick: (handler) => {
      tray.on('click', () => handler());
    },
    destroy: () => {
      if (exposeTrayMenu) {
        delete (globalThis as { __botsTrayMenu?: Menu }).__botsTrayMenu;
      }
      tray.destroy();
    },
  };
}

function attachWindowSecurityGuards(
  win: BrowserWindow,
  allowedDevOrigin: string | null,
): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        void shell.openExternal(parsed.toString());
      }
    } catch {
      // Ignore malformed external URLs.
    }
    return { action: 'deny' };
  });

  const guardNavigation = (
    event: { preventDefault: () => void },
    targetUrl: string,
  ): void => {
    if (
      !isTrustedRendererUrl(
        targetUrl,
        TRUSTED_RENDERER_FILE_URL,
        allowedDevOrigin,
      )
    ) {
      event.preventDefault();
    }
  };

  win.webContents.on('will-navigate', guardNavigation);
  win.webContents.on('will-redirect', guardNavigation);
}

function positionWindowOnCursorDisplay(win: BrowserWindow): void {
  if (win.isDestroyed()) {
    return;
  }
  const { workArea } = screen.getDisplayNearestPoint(
    screen.getCursorScreenPoint(),
  );
  const bounds = win.getBounds();
  const width = Math.min(bounds.width, workArea.width);
  const height = Math.min(bounds.height, workArea.height);
  const x = Math.round(workArea.x + (workArea.width - width) / 2);
  const y = Math.round(workArea.y + (workArea.height - height) / 2);
  win.setBounds({ x, y, width, height });
}

function toElectronWindowAdapter(
  win: BrowserWindow,
  options?: { repositionOnCursorDisplay?: boolean },
): DesktopWindowAdapter {
  return {
    isDestroyed: () => win.isDestroyed(),
    isMinimized: () => win.isMinimized(),
    isVisible: () => win.isVisible(),
    isFocused: () => win.isFocused(),
    show: () => win.show(),
    hide: () => win.hide(),
    restore: () => win.restore(),
    focus: () => win.focus(),
    destroy: () => {
      if (!win.isDestroyed()) {
        win.destroy();
      }
    },
    onClose: (handler) => {
      win.on('close', (event) => handler(event));
    },
    onClosed: (handler) => {
      win.on('closed', () => handler());
    },
    onBlur: (handler) => {
      win.on('blur', () => handler());
    },
    sendQuickCaptureHidden: () => {
      if (!win.isDestroyed()) {
        win.webContents.send(DESKTOP_IPC_CHANNELS.QUICK_CAPTURE_HIDDEN);
      }
    },
    sendSessionCleared: () => {
      if (!win.isDestroyed()) {
        win.webContents.send(DESKTOP_IPC_CHANNELS.SESSION_CLEARED);
      }
    },
    sendSessionUpdated: () => {
      if (!win.isDestroyed()) {
        win.webContents.send(DESKTOP_IPC_CHANNELS.SESSION_UPDATED);
      }
    },
    sendHostModeUpdated: (mode: DesktopHostMode) => {
      if (!win.isDestroyed()) {
        win.webContents.send(DESKTOP_IPC_CHANNELS.HOST_MODE_UPDATED, mode);
      }
    },
    sendNavigateSession: (sessionId: string) => {
      if (!win.isDestroyed()) {
        win.webContents.send(DESKTOP_IPC_CHANNELS.NAVIGATE_SESSION, sessionId);
      }
    },
    ...(options?.repositionOnCursorDisplay
      ? { repositionToCursorDisplay: () => positionWindowOnCursorDisplay(win) }
      : {}),
  };
}

async function createElectronMainWindow(
  rendererDevUrl: string | null,
  allowedDevOrigin: string | null,
  onWindowRef: (win: BrowserWindow | null) => void,
): Promise<DesktopWindowAdapter> {
  const win = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 860,
    minHeight: 600,
    title: 'Bots',
    backgroundColor: '#09090b',
    show: false,
    webPreferences: {
      ...BROWSER_WINDOW_SECURITY_PREFERENCES,
      preload: PRELOAD_PATH,
    },
  });

  onWindowRef(win);
  win.once('closed', () => {
    onWindowRef(null);
  });

  attachWindowSecurityGuards(win, allowedDevOrigin);
  win.once('ready-to-show', () => {
    win.show();
  });

  if (rendererDevUrl) {
    await win.loadURL(rendererDevUrl);
  } else {
    await win.loadFile(RENDERER_INDEX_PATH);
  }

  return toElectronWindowAdapter(win);
}

async function createElectronQuickCaptureWindow(
  rendererDevUrl: string | null,
  allowedDevOrigin: string | null,
  onWindowRef: (win: BrowserWindow | null) => void,
): Promise<DesktopWindowAdapter> {
  const win = new BrowserWindow({
    width: QUICK_CAPTURE_WIDTH,
    height: QUICK_CAPTURE_HEIGHT,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: true,
    title: 'Bots Quick Capture',
    backgroundColor: '#09090b',
    show: false,
    webPreferences: {
      ...BROWSER_WINDOW_SECURITY_PREFERENCES,
      preload: PRELOAD_PATH,
    },
  });

  onWindowRef(win);
  win.once('closed', () => {
    onWindowRef(null);
  });

  positionWindowOnCursorDisplay(win);
  attachWindowSecurityGuards(win, allowedDevOrigin);

  if (rendererDevUrl) {
    const devUrl = new URL(rendererDevUrl);
    devUrl.hash = QUICK_CAPTURE_HASH;
    await win.loadURL(devUrl.toString());
  } else {
    await win.loadFile(RENDERER_INDEX_PATH, { hash: QUICK_CAPTURE_HASH });
  }

  return toElectronWindowAdapter(win, { repositionOnCursorDisplay: true });
}

function createElectronNotificationAdapter(): DesktopNotificationAdapter {
  return {
    show: ({ title, body, onClick }) => {
      if (!Notification.isSupported()) {
        return;
      }
      const notification = new Notification({ title, body });
      if (onClick) {
        notification.on('click', () => onClick());
      }
      notification.show();
    },
  };
}

function bootstrapDesktopMain(): void {
  // Apply isolated userData path before reading userData or taking the single-instance lock.
  applyUserDataDirOverride(app, process.env);

  const endpoints = resolveDesktopServerEndpoints(process.env);
  const rendererDevUrl = resolveRendererDevUrl(process.env);
  const allowedDevOrigin = rendererDevUrl
    ? new URL(rendererDevUrl).origin
    : null;

  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => {
      event.preventDefault();
    });
  });

  const userDataDir = app.getPath('userData');
  const credentialStore = new DesktopCredentialStore({
    storageDir: userDataDir,
    safeStorage,
  });

  const browserController = new BrowserController({
    profileDir: join(userDataDir, 'browser-profile'),
    resizeJpeg: (buffer, maxWidth, quality) => {
      const image = nativeImage.createFromBuffer(buffer);
      const size = image.getSize();
      if (size.width > maxWidth) {
        const resized = image.resize({ width: maxWidth });
        const resizedSize = resized.getSize();
        return {
          buffer: resized.toJPEG(quality),
          width: resizedSize.width,
          height: resizedSize.height,
        };
      }
      return { buffer, width: size.width, height: size.height };
    },
  });

  let lifecycle: DesktopLifecycleController | null = null;
  let mainWindowRef: BrowserWindow | null = null;
  let quickCaptureWindowRef: BrowserWindow | null = null;
  const trashItem = createDesktopTrashItemHandler({
    isPackaged: app.isPackaged,
    env: process.env,
    shellTrashItem: (targetPath) => shell.trashItem(targetPath),
  });

  const machineBridge = new MachineBridgeClient({
    serverBaseUrl: endpoints.serverBaseUrl,
    serverMachineWsUrl: endpoints.serverMachineWsUrl,
    credentialStore,
    browserController,
    trashItem,
    appVersion: app.getVersion(),
    onApprovalRequested: (frame) => {
      lifecycle?.notifyApprovalRequested(frame);
    },
    onActivityNotified: (frame) => {
      lifecycle?.notifyActivityNotified(frame);
    },
  });

  lifecycle = new DesktopLifecycleController({
    app: createElectronAppAdapter(),
    globalShortcut: {
      register: (accelerator, callback) =>
        globalShortcut.register(accelerator, callback),
      unregister: (accelerator) => globalShortcut.unregister(accelerator),
    },
    machineBridge,
    browserController,
    notification: createElectronNotificationAdapter(),
    onReadySetup: () => {
      session.defaultSession.setPermissionRequestHandler(
        createDesktopPermissionRequestHandler({
          trustedRendererFileUrl: TRUSTED_RENDERER_FILE_URL,
          allowedDevOrigin,
        }),
      );
      registerDesktopIpcHandlers({
        ipcMain,
        credentialStore,
        endpoints,
        appVersion: app.getVersion(),
        trustedRendererFileUrl: TRUSTED_RENDERER_FILE_URL,
        allowedDevOrigin,
        consumePendingNavigateSessionId: () =>
          lifecycle?.consumePendingNavigateSessionId() ?? null,
        getMainWindowWebContentsId: () =>
          mainWindowRef && !mainWindowRef.isDestroyed()
            ? mainWindowRef.webContents.id
            : null,
        getQuickCaptureWebContentsId: () =>
          quickCaptureWindowRef && !quickCaptureWindowRef.isDestroyed()
            ? quickCaptureWindowRef.webContents.id
            : null,
        hideQuickCapture: () => lifecycle?.hideQuickCapture(),
        openMainWindow: async () => {
          await lifecycle?.showOrCreateMainWindow();
        },
        readClipboardImage: () => readClipboardImage(clipboard),
        captureScreen: () =>
          captureCursorDisplayScreen({
            screen,
            desktopCapturer,
            systemPreferences,
          }),
        setQuickCaptureInteractionState: (state) =>
          lifecycle?.setQuickCaptureInteractionState(state),
      });
      machineBridge.start();
      credentialStore.onTokenChange((token) => {
        if (token === null) {
          void browserController.close();
          lifecycle?.notifySessionCleared();
        } else {
          lifecycle?.notifySessionUpdated();
        }
      });
      credentialStore.onHostModeChange((mode) => {
        machineBridge.setHostMode(mode);
        lifecycle?.notifyHostModeUpdated(mode);
      });
    },
    createMainWindow: () =>
      createElectronMainWindow(rendererDevUrl, allowedDevOrigin, (win) => {
        mainWindowRef = win;
      }),
    createQuickCaptureWindow: () =>
      createElectronQuickCaptureWindow(
        rendererDevUrl,
        allowedDevOrigin,
        (win) => {
          quickCaptureWindowRef = win;
        },
      ),
    createTray: () => createElectronTrayAdapter(),
  });

  lifecycle.start();
}

bootstrapDesktopMain();

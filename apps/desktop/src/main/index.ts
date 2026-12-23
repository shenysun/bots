import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  ipcMain,
  nativeImage,
  safeStorage,
  session,
  shell,
  type MenuItemConstructorOptions,
} from 'electron';
import { DESKTOP_IPC_CHANNELS } from '../shared/ipc.js';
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
import { createTrayIconPngBuffer } from './tray-icon.js';

const MAIN_DIR = dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = join(MAIN_DIR, '../preload/index.cjs');
const RENDERER_INDEX_PATH = join(MAIN_DIR, '../renderer/index.html');
const TRUSTED_RENDERER_FILE_URL = pathToFileURL(RENDERER_INDEX_PATH).href;
const BEFORE_QUIT_TEARDOWN_TIMEOUT_MS = 5_000;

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

  return {
    setToolTip: (text) => tray.setToolTip(text),
    setContextMenu: (items) => {
      const menu = Menu.buildFromTemplate(toElectronMenuTemplate(items));
      tray.setContextMenu(menu);
    },
    onClick: (handler) => {
      tray.on('click', () => handler());
    },
    destroy: () => tray.destroy(),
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

function toElectronWindowAdapter(win: BrowserWindow): DesktopWindowAdapter {
  return {
    isDestroyed: () => win.isDestroyed(),
    isMinimized: () => win.isMinimized(),
    isVisible: () => win.isVisible(),
    isFocused: () => win.isFocused(),
    show: () => win.show(),
    hide: () => win.hide(),
    restore: () => win.restore(),
    focus: () => win.focus(),
    onClose: (handler) => {
      win.on('close', (event) => handler(event));
    },
    onClosed: (handler) => {
      win.on('closed', () => handler());
    },
    sendSessionCleared: () => {
      if (!win.isDestroyed()) {
        win.webContents.send(DESKTOP_IPC_CHANNELS.SESSION_CLEARED);
      }
    },
    sendNavigateSession: (sessionId: string) => {
      if (!win.isDestroyed()) {
        win.webContents.send(DESKTOP_IPC_CHANNELS.NAVIGATE_SESSION, sessionId);
      }
    },
  };
}

async function createElectronMainWindow(
  rendererDevUrl: string | null,
  allowedDevOrigin: string | null,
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
  const machineBridge = new MachineBridgeClient({
    serverBaseUrl: endpoints.serverBaseUrl,
    serverMachineWsUrl: endpoints.serverMachineWsUrl,
    credentialStore,
    browserController,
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
      });
      machineBridge.start();
      credentialStore.onTokenChange((token) => {
        if (token === null) {
          void browserController.close();
          lifecycle?.notifySessionCleared();
        }
      });
    },
    createMainWindow: () =>
      createElectronMainWindow(rendererDevUrl, allowedDevOrigin),
    createTray: () => createElectronTrayAdapter(),
  });

  lifecycle.start();
}

bootstrapDesktopMain();

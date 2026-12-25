import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import {
  DesktopClipboardImageResultSchema,
  DesktopQuickCaptureInteractionStateSchema,
  DesktopScreenCaptureResultSchema,
  SetDesktopHostModeInputSchema,
  type DesktopClipboardImageResult,
  type DesktopHostMode,
  type DesktopQuickCaptureInteractionState,
  type DesktopScreenCaptureResult,
} from '@bots/protocol';
import {
  DESKTOP_IPC_CHANNELS,
  type DesktopRuntimeInfo,
} from '../shared/ipc.js';
import type { DesktopCredentialStore } from './credential-store.js';
import type { DesktopServerEndpoints } from './desktop-config.js';

export interface DesktopIpcHandlerDeps {
  readonly ipcMain: Pick<IpcMain, 'handle' | 'removeHandler'>;
  readonly credentialStore: DesktopCredentialStore;
  readonly endpoints: DesktopServerEndpoints;
  readonly appVersion: string;
  readonly trustedRendererFileUrl: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly allowedDevOrigin?: string | null;
  readonly consumePendingNavigateSessionId?: () => string | null;
  readonly getMainWindowWebContentsId?: () => number | null;
  readonly getQuickCaptureWebContentsId?: () => number | null;
  readonly hideQuickCapture?: () => void | Promise<void>;
  readonly openMainWindow?: () => void | Promise<void>;
  readonly readClipboardImage?: () =>
    | DesktopClipboardImageResult
    | Promise<DesktopClipboardImageResult>;
  readonly captureScreen?: () =>
    | DesktopScreenCaptureResult
    | Promise<DesktopScreenCaptureResult>;
  readonly setQuickCaptureInteractionState?: (
    state: DesktopQuickCaptureInteractionState,
  ) => void | Promise<void>;
}

export function isTrustedRendererUrl(
  rawSenderUrl: string | undefined,
  trustedRendererFileUrl: string,
  allowedDevOrigin: string | null,
): boolean {
  if (!rawSenderUrl) {
    return false;
  }
  try {
    const parsed = new URL(rawSenderUrl);
    if (parsed.protocol === 'file:') {
      const normalizedSender = `${parsed.origin}${parsed.pathname}`;
      const expected = new URL(trustedRendererFileUrl);
      return normalizedSender === `${expected.origin}${expected.pathname}`;
    }
    if (allowedDevOrigin && parsed.origin === allowedDevOrigin) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function assertTrustedSender(
  event: IpcMainInvokeEvent,
  trustedRendererFileUrl: string,
  allowedDevOrigin: string | null,
): void {
  if (
    event.sender.mainFrame &&
    event.senderFrame &&
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('Untrusted IPC sub-frame sender');
  }
  const senderUrl = event.senderFrame?.url ?? event.sender.getURL();
  if (
    !isTrustedRendererUrl(senderUrl, trustedRendererFileUrl, allowedDevOrigin)
  ) {
    throw new Error('Untrusted IPC sender');
  }
}

function assertMainWindowSender(
  event: IpcMainInvokeEvent,
  trustedRendererFileUrl: string,
  allowedDevOrigin: string | null,
  getMainWindowWebContentsId: (() => number | null) | undefined,
): void {
  assertTrustedSender(event, trustedRendererFileUrl, allowedDevOrigin);
  if (event.sender.isDestroyed?.()) {
    throw new Error('Untrusted destroyed IPC sender');
  }
  const mainWindowWebContentsId = getMainWindowWebContentsId?.() ?? null;
  if (
    typeof mainWindowWebContentsId !== 'number' ||
    event.sender.id !== mainWindowWebContentsId
  ) {
    throw new Error('Untrusted main window IPC sender');
  }
}

function assertQuickCaptureSender(
  event: IpcMainInvokeEvent,
  trustedRendererFileUrl: string,
  allowedDevOrigin: string | null,
  getQuickCaptureWebContentsId: (() => number | null) | undefined,
): void {
  assertTrustedSender(event, trustedRendererFileUrl, allowedDevOrigin);
  if (event.sender.isDestroyed?.()) {
    throw new Error('Untrusted destroyed IPC sender');
  }
  const quickCaptureWebContentsId = getQuickCaptureWebContentsId?.() ?? null;
  if (
    typeof quickCaptureWebContentsId !== 'number' ||
    event.sender.id !== quickCaptureWebContentsId
  ) {
    throw new Error('Untrusted Quick Capture IPC sender');
  }
}

export function registerDesktopIpcHandlers(
  deps: DesktopIpcHandlerDeps,
): () => void {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const allowedDevOrigin = deps.allowedDevOrigin ?? null;
  const { trustedRendererFileUrl } = deps;

  deps.ipcMain.handle(
    DESKTOP_IPC_CHANNELS.GET_RUNTIME_INFO,
    async (event): Promise<DesktopRuntimeInfo> => {
      assertTrustedSender(event, trustedRendererFileUrl, allowedDevOrigin);
      const machineId = await deps.credentialStore.getOrCreateMachineId();
      const hostMode = await deps.credentialStore.getHostMode();
      const shouldConsumePendingNavigate = deps.getMainWindowWebContentsId
        ? (() => {
            const mainId = deps.getMainWindowWebContentsId();
            return mainId !== null && event.sender.id === mainId;
          })()
        : true;
      return {
        machineId,
        hostMode,
        platform,
        arch,
        appVersion: deps.appVersion,
        serverBaseUrl: deps.endpoints.serverBaseUrl,
        serverWsUrl: deps.endpoints.serverWsUrl,
        credentialEncryptionAvailable:
          deps.credentialStore.isEncryptionAvailable(),
        pendingNavigateSessionId: shouldConsumePendingNavigate
          ? (deps.consumePendingNavigateSessionId?.() ?? null)
          : null,
      };
    },
  );

  deps.ipcMain.handle(
    DESKTOP_IPC_CHANNELS.GET_SESSION_TOKEN,
    async (event): Promise<string | null> => {
      assertTrustedSender(event, trustedRendererFileUrl, allowedDevOrigin);
      return deps.credentialStore.getSessionToken();
    },
  );

  deps.ipcMain.handle(
    DESKTOP_IPC_CHANNELS.SET_SESSION_TOKEN,
    async (event, rawToken: unknown): Promise<void> => {
      assertTrustedSender(event, trustedRendererFileUrl, allowedDevOrigin);
      if (typeof rawToken !== 'string' || rawToken.trim().length === 0) {
        throw new Error('Invalid session token payload');
      }
      await deps.credentialStore.setSessionToken(rawToken);
    },
  );

  deps.ipcMain.handle(
    DESKTOP_IPC_CHANNELS.CLEAR_SESSION_TOKEN,
    async (event): Promise<void> => {
      assertTrustedSender(event, trustedRendererFileUrl, allowedDevOrigin);
      await deps.credentialStore.clearSessionToken();
    },
  );

  deps.ipcMain.handle(
    DESKTOP_IPC_CHANNELS.SET_HOST_MODE,
    async (event, rawInput: unknown): Promise<DesktopHostMode> => {
      assertMainWindowSender(
        event,
        trustedRendererFileUrl,
        allowedDevOrigin,
        deps.getMainWindowWebContentsId,
      );
      const { hostMode } = SetDesktopHostModeInputSchema.parse(rawInput);
      await deps.credentialStore.setHostMode(hostMode);
      return hostMode;
    },
  );

  deps.ipcMain.handle(
    DESKTOP_IPC_CHANNELS.HIDE_QUICK_CAPTURE,
    async (event): Promise<void> => {
      assertQuickCaptureSender(
        event,
        trustedRendererFileUrl,
        allowedDevOrigin,
        deps.getQuickCaptureWebContentsId,
      );
      await deps.hideQuickCapture?.();
    },
  );

  deps.ipcMain.handle(
    DESKTOP_IPC_CHANNELS.OPEN_MAIN_WINDOW,
    async (event): Promise<void> => {
      assertTrustedSender(event, trustedRendererFileUrl, allowedDevOrigin);
      await deps.openMainWindow?.();
    },
  );

  deps.ipcMain.handle(
    DESKTOP_IPC_CHANNELS.READ_CLIPBOARD_IMAGE,
    async (event): Promise<DesktopClipboardImageResult> => {
      assertQuickCaptureSender(
        event,
        trustedRendererFileUrl,
        allowedDevOrigin,
        deps.getQuickCaptureWebContentsId,
      );
      const result = deps.readClipboardImage
        ? await deps.readClipboardImage()
        : ({ ok: false, reason: 'unavailable' } as const);
      return DesktopClipboardImageResultSchema.parse(result);
    },
  );

  deps.ipcMain.handle(
    DESKTOP_IPC_CHANNELS.CAPTURE_SCREEN,
    async (event): Promise<DesktopScreenCaptureResult> => {
      assertQuickCaptureSender(
        event,
        trustedRendererFileUrl,
        allowedDevOrigin,
        deps.getQuickCaptureWebContentsId,
      );
      const result = deps.captureScreen
        ? await deps.captureScreen()
        : ({ ok: false, reason: 'unavailable' } as const);
      return DesktopScreenCaptureResultSchema.parse(result);
    },
  );

  deps.ipcMain.handle(
    DESKTOP_IPC_CHANNELS.SET_QUICK_CAPTURE_INTERACTION_STATE,
    async (event, rawState: unknown): Promise<void> => {
      assertQuickCaptureSender(
        event,
        trustedRendererFileUrl,
        allowedDevOrigin,
        deps.getQuickCaptureWebContentsId,
      );
      const state = DesktopQuickCaptureInteractionStateSchema.parse(rawState);
      await deps.setQuickCaptureInteractionState?.(state);
    },
  );

  return () => {
    deps.ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.GET_RUNTIME_INFO);
    deps.ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.GET_SESSION_TOKEN);
    deps.ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.SET_SESSION_TOKEN);
    deps.ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.CLEAR_SESSION_TOKEN);
    deps.ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.SET_HOST_MODE);
    deps.ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.HIDE_QUICK_CAPTURE);
    deps.ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.OPEN_MAIN_WINDOW);
    deps.ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.READ_CLIPBOARD_IMAGE);
    deps.ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.CAPTURE_SCREEN);
    deps.ipcMain.removeHandler(
      DESKTOP_IPC_CHANNELS.SET_QUICK_CAPTURE_INTERACTION_STATE,
    );
  };
}

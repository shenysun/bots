import { contextBridge, ipcRenderer } from 'electron';
import type {
  DesktopClipboardImageResult,
  DesktopHostMode,
  DesktopQuickCaptureInteractionState,
  DesktopScreenCaptureResult,
} from '@bots/protocol';
import {
  DESKTOP_IPC_CHANNELS,
  type DesktopHostBridge,
  type DesktopRuntimeInfo,
} from '../shared/ipc.js';

const desktopHostBridge: DesktopHostBridge = Object.freeze({
  getRuntimeInfo: (): Promise<DesktopRuntimeInfo> =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.GET_RUNTIME_INFO),
  getSessionToken: (): Promise<string | null> =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.GET_SESSION_TOKEN),
  setSessionToken: (token: string): Promise<void> =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.SET_SESSION_TOKEN, token),
  clearSessionToken: (): Promise<void> =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.CLEAR_SESSION_TOKEN),
  setHostMode: (mode: DesktopHostMode): Promise<DesktopHostMode> =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.SET_HOST_MODE, { hostMode: mode }),
  hideQuickCapture: (): Promise<void> =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.HIDE_QUICK_CAPTURE),
  openMainWindow: (): Promise<void> =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.OPEN_MAIN_WINDOW),
  readClipboardImage: (): Promise<DesktopClipboardImageResult> =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.READ_CLIPBOARD_IMAGE),
  captureScreen: (): Promise<DesktopScreenCaptureResult> =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.CAPTURE_SCREEN),
  setQuickCaptureInteractionState: (
    state: DesktopQuickCaptureInteractionState,
  ): Promise<void> =>
    ipcRenderer.invoke(
      DESKTOP_IPC_CHANNELS.SET_QUICK_CAPTURE_INTERACTION_STATE,
      state,
    ),
  onHostModeUpdated: (
    listener: (mode: DesktopHostMode) => void,
  ): (() => void) => {
    const wrapped = (_event: unknown, mode: unknown) => {
      // Preload stays zero-dependency (`import type` only) so the sandboxed CJS bundle only requires `electron`.
      if (mode === 'desktop_host' || mode === 'remote_only') {
        listener(mode);
      }
    };
    ipcRenderer.on(DESKTOP_IPC_CHANNELS.HOST_MODE_UPDATED, wrapped);
    return () => {
      ipcRenderer.removeListener(
        DESKTOP_IPC_CHANNELS.HOST_MODE_UPDATED,
        wrapped,
      );
    };
  },
  onSessionCleared: (listener: () => void): (() => void) => {
    const wrapped = () => {
      listener();
    };
    ipcRenderer.on(DESKTOP_IPC_CHANNELS.SESSION_CLEARED, wrapped);
    return () => {
      ipcRenderer.removeListener(DESKTOP_IPC_CHANNELS.SESSION_CLEARED, wrapped);
    };
  },
  onSessionUpdated: (listener: () => void): (() => void) => {
    const wrapped = () => {
      listener();
    };
    ipcRenderer.on(DESKTOP_IPC_CHANNELS.SESSION_UPDATED, wrapped);
    return () => {
      ipcRenderer.removeListener(DESKTOP_IPC_CHANNELS.SESSION_UPDATED, wrapped);
    };
  },
  onNavigateSession: (listener: (sessionId: string) => void): (() => void) => {
    const wrapped = (_event: unknown, sessionId: unknown) => {
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        listener(sessionId);
      }
    };
    ipcRenderer.on(DESKTOP_IPC_CHANNELS.NAVIGATE_SESSION, wrapped);
    return () => {
      ipcRenderer.removeListener(DESKTOP_IPC_CHANNELS.NAVIGATE_SESSION, wrapped);
    };
  },
  onQuickCaptureHidden: (listener: () => void): (() => void) => {
    const wrapped = () => {
      listener();
    };
    ipcRenderer.on(DESKTOP_IPC_CHANNELS.QUICK_CAPTURE_HIDDEN, wrapped);
    return () => {
      ipcRenderer.removeListener(
        DESKTOP_IPC_CHANNELS.QUICK_CAPTURE_HIDDEN,
        wrapped,
      );
    };
  },
});

contextBridge.exposeInMainWorld('botsDesktop', desktopHostBridge);

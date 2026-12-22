import { contextBridge, ipcRenderer } from 'electron';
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
  onSessionCleared: (listener: () => void): (() => void) => {
    const wrapped = () => {
      listener();
    };
    ipcRenderer.on(DESKTOP_IPC_CHANNELS.SESSION_CLEARED, wrapped);
    return () => {
      ipcRenderer.removeListener(DESKTOP_IPC_CHANNELS.SESSION_CLEARED, wrapped);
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
});

contextBridge.exposeInMainWorld('botsDesktop', desktopHostBridge);

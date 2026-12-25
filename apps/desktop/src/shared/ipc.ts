import type {
  DesktopClipboardImageResult,
  DesktopHostMode,
  DesktopQuickCaptureInteractionState,
  DesktopScreenCaptureResult,
} from '@bots/protocol';

export const DESKTOP_IPC_CHANNELS = Object.freeze({
  GET_RUNTIME_INFO: 'bots:desktop:get-runtime-info',
  GET_SESSION_TOKEN: 'bots:desktop:get-session-token',
  SET_SESSION_TOKEN: 'bots:desktop:set-session-token',
  CLEAR_SESSION_TOKEN: 'bots:desktop:clear-session-token',
  SET_HOST_MODE: 'bots:desktop:set-host-mode',
  HOST_MODE_UPDATED: 'bots:desktop:host-mode-updated',
  SESSION_CLEARED: 'bots:desktop:session-cleared',
  SESSION_UPDATED: 'bots:desktop:session-updated',
  NAVIGATE_SESSION: 'bots:desktop:navigate-session',
  HIDE_QUICK_CAPTURE: 'bots:desktop:hide-quick-capture',
  OPEN_MAIN_WINDOW: 'bots:desktop:open-main-window',
  READ_CLIPBOARD_IMAGE: 'bots:desktop:read-clipboard-image',
  CAPTURE_SCREEN: 'bots:desktop:capture-screen',
  SET_QUICK_CAPTURE_INTERACTION_STATE:
    'bots:desktop:set-quick-capture-interaction-state',
  QUICK_CAPTURE_HIDDEN: 'bots:desktop:quick-capture-hidden',
} as const);

export interface DesktopRuntimeInfo {
  readonly machineId: string;
  readonly hostMode: DesktopHostMode;
  readonly platform: string;
  readonly arch: string;
  readonly appVersion: string;
  readonly serverBaseUrl: string;
  readonly serverWsUrl: string;
  readonly credentialEncryptionAvailable: boolean;
  readonly pendingNavigateSessionId?: string | null;
}

export interface DesktopHostBridge {
  getRuntimeInfo(): Promise<DesktopRuntimeInfo>;
  getSessionToken(): Promise<string | null>;
  setSessionToken(token: string): Promise<void>;
  clearSessionToken(): Promise<void>;
  setHostMode(mode: DesktopHostMode): Promise<DesktopHostMode>;
  hideQuickCapture(): Promise<void>;
  openMainWindow(): Promise<void>;
  readClipboardImage(): Promise<DesktopClipboardImageResult>;
  captureScreen(): Promise<DesktopScreenCaptureResult>;
  setQuickCaptureInteractionState(
    state: DesktopQuickCaptureInteractionState,
  ): Promise<void>;
  onHostModeUpdated(listener: (mode: DesktopHostMode) => void): () => void;
  onSessionCleared(listener: () => void): () => void;
  onSessionUpdated(listener: () => void): () => void;
  onNavigateSession(listener: (sessionId: string) => void): () => void;
  onQuickCaptureHidden(listener: () => void): () => void;
}

declare global {
  interface Window {
    readonly botsDesktop?: DesktopHostBridge;
  }
}

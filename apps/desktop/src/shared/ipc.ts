export const DESKTOP_IPC_CHANNELS = Object.freeze({
  GET_RUNTIME_INFO: 'bots:desktop:get-runtime-info',
  GET_SESSION_TOKEN: 'bots:desktop:get-session-token',
  SET_SESSION_TOKEN: 'bots:desktop:set-session-token',
  CLEAR_SESSION_TOKEN: 'bots:desktop:clear-session-token',
} as const);

export interface DesktopRuntimeInfo {
  readonly machineId: string;
  readonly platform: string;
  readonly arch: string;
  readonly appVersion: string;
  readonly serverBaseUrl: string;
  readonly serverWsUrl: string;
  readonly credentialEncryptionAvailable: boolean;
}

export interface DesktopHostBridge {
  getRuntimeInfo(): Promise<DesktopRuntimeInfo>;
  getSessionToken(): Promise<string | null>;
  setSessionToken(token: string): Promise<void>;
  clearSessionToken(): Promise<void>;
}

declare global {
  interface Window {
    readonly botsDesktop?: DesktopHostBridge;
  }
}

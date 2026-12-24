import {
  createBrowserPlatformBridge,
  type PlatformBridge,
  type WebSocketLike,
} from '@bots/client-core';
import type { DesktopHostBridge } from '../shared/ipc.js';

export interface DesktopPlatformBridgeOptions {
  readonly customFetch?: typeof globalThis.fetch;
  readonly customCreateWebSocket?: (url: string) => WebSocketLike;
}

export function buildDesktopPlatformBridge(
  hostBridge: DesktopHostBridge,
  options: DesktopPlatformBridgeOptions = {},
): PlatformBridge {
  const baseBridge = createBrowserPlatformBridge();

  return {
    ...baseBridge,
    fetch: options.customFetch ?? baseBridge.fetch,
    createWebSocket: options.customCreateWebSocket ?? baseBridge.createWebSocket,
    sessionToken: {
      get: () => hostBridge.getSessionToken(),
      set: (token: string) => hostBridge.setSessionToken(token),
      clear: () => hostBridge.clearSessionToken(),
    },
  };
}

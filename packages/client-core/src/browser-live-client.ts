import {
  BrowserLiveServerMessageSchema,
  decodeBrowserLiveFrameEnvelope,
  type BrowserLiveClientCommand,
  type BrowserLiveFallbackScreenshotMessage,
  type BrowserLiveFrameMeta,
  type BrowserLiveInputRejectedMessage,
  type BrowserLiveMode,
  type BrowserLiveModeMessage,
  type BrowserLiveReadyMessage,
  type BrowserLiveServerMessage,
  type BrowserLiveUnavailableMessage,
} from '@bots/protocol';

export type {
  BrowserLiveFallbackScreenshotMessage,
  BrowserLiveInputRejectedMessage,
  BrowserLiveModeMessage,
  BrowserLiveReadyMessage,
  BrowserLiveServerMessage,
  BrowserLiveUnavailableMessage,
};
export type BrowserLiveControlMessage = BrowserLiveServerMessage;

export interface BrowserLiveClientCallbacks {
  onReady?: (msg: BrowserLiveReadyMessage) => void;
  onFrame?: (meta: BrowserLiveFrameMeta, jpeg: Uint8Array) => void;
  onFallback?: (msg: BrowserLiveFallbackScreenshotMessage) => void;
  onUnavailable?: (msg: BrowserLiveUnavailableMessage) => void;
  onMode?: (msg: BrowserLiveModeMessage) => void;
  onInputRejected?: (msg: BrowserLiveInputRejectedMessage) => void;
  onClose?: (code: number, reason: string) => void;
}

export interface BrowserLiveClientHandle {
  sendCommand(command: BrowserLiveClientCommand): void;
  setMode(mode: BrowserLiveMode): void;
  close(): void;
}

export function buildBrowserLiveWsUrl(
  baseUrl: string,
  wsPath: string,
  ticket: string,
): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '').replace(/^http/, 'ws');
  const path = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  return `${normalizedBase}${path}?ticket=${encodeURIComponent(ticket)}`;
}

export function createBrowserLiveClient(
  wsUrl: string,
  callbacks: BrowserLiveClientCallbacks,
): BrowserLiveClientHandle {
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';

  ws.addEventListener('message', (event) => {
    if (event.data instanceof ArrayBuffer) {
      const decoded = decodeBrowserLiveFrameEnvelope(new Uint8Array(event.data));
      if (decoded.ok) {
        callbacks.onFrame?.(decoded.meta, decoded.jpeg);
      }
      return;
    }
    if (typeof event.data !== 'string') {
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(event.data);
    } catch {
      return;
    }
    const parsed = BrowserLiveServerMessageSchema.safeParse(raw);
    if (!parsed.success) {
      return;
    }
    const msg = parsed.data;
    if (msg.type === 'ready') {
      callbacks.onReady?.(msg);
    } else if (msg.type === 'fallback_screenshot') {
      callbacks.onFallback?.(msg);
    } else if (msg.type === 'unavailable') {
      callbacks.onUnavailable?.(msg);
    } else if (msg.type === 'mode') {
      callbacks.onMode?.(msg);
    } else if (msg.type === 'input_rejected') {
      callbacks.onInputRejected?.(msg);
    }
  });

  ws.addEventListener('close', (event) => {
    callbacks.onClose?.(event.code, event.reason);
  });

  const sendCommand = (command: BrowserLiveClientCommand): void => {
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    ws.send(JSON.stringify(command));
  };

  return {
    sendCommand,
    setMode(mode: BrowserLiveMode) {
      sendCommand({ type: 'set_mode', mode });
    },
    close() {
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close(1000, 'Viewer closed');
      }
    },
  };
}

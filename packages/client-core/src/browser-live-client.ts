import {
  decodeBrowserLiveFrameEnvelope,
  type BrowserLiveClientCommand,
  type BrowserLiveFrameMeta,
  type BrowserLiveMode,
} from '@bots/protocol';

export interface BrowserLiveReadyMessage {
  readonly type: 'ready';
  readonly liveSessionId: string;
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly mode: BrowserLiveMode;
}

export interface BrowserLiveFallbackScreenshotMessage {
  readonly type: 'fallback_screenshot';
  readonly url: string;
  readonly title: string;
  readonly mimeType: string;
  readonly base64: string;
  readonly width: number;
  readonly height: number;
  readonly reason: string;
}

export interface BrowserLiveUnavailableMessage {
  readonly type: 'unavailable';
  readonly reason: string;
}

export interface BrowserLiveModeMessage {
  readonly type: 'mode';
  readonly mode: BrowserLiveMode;
}

export interface BrowserLiveInputRejectedMessage {
  readonly type: 'input_rejected';
  readonly code: string;
  readonly message: string;
}

export type BrowserLiveControlMessage =
  | BrowserLiveReadyMessage
  | BrowserLiveFallbackScreenshotMessage
  | BrowserLiveUnavailableMessage
  | BrowserLiveModeMessage
  | BrowserLiveInputRejectedMessage;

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
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(event.data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (parsed.type === 'ready') {
      callbacks.onReady?.(parsed as unknown as BrowserLiveReadyMessage);
    } else if (parsed.type === 'fallback_screenshot') {
      callbacks.onFallback?.(
        parsed as unknown as BrowserLiveFallbackScreenshotMessage,
      );
    } else if (parsed.type === 'unavailable') {
      callbacks.onUnavailable?.(
        parsed as unknown as BrowserLiveUnavailableMessage,
      );
    } else if (parsed.type === 'mode') {
      callbacks.onMode?.(parsed as unknown as BrowserLiveModeMessage);
    } else if (parsed.type === 'input_rejected') {
      callbacks.onInputRejected?.(
        parsed as unknown as BrowserLiveInputRejectedMessage,
      );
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

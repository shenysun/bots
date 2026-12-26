import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type {
  MachineCredentialSource,
  MachineWebSocketLike,
  PlatformBridge,
  WebSocketLike,
} from '@bots/client-core';
import type { ServerToMachineFrame } from '@bots/protocol';

export function createBearerBridge(initialToken: string | null = null): {
  bridge: PlatformBridge;
  getStoredToken: () => string | null;
} {
  let storedToken = initialToken;
  const storageMap = new Map<string, string>();
  const bridge: PlatformBridge = {
    sessionToken: {
      get: () => storedToken,
      set: (token) => {
        storedToken = token;
      },
      clear: () => {
        storedToken = null;
      },
    },
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.delete('cookie');
      return globalThis.fetch(input, { ...init, headers });
    },
    createWebSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
    storage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => {
        storageMap.set(k, v);
      },
      removeItem: (k) => {
        storageMap.delete(k);
      },
    },
    randomUUID: () => randomUUID(),
  };
  return { bridge, getStoredToken: () => storedToken };
}

export function createNodeMachineWsAdapter(url: string): MachineWebSocketLike {
  const ws = new WebSocket(url);
  const adapter: MachineWebSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data: string) => ws.send(data),
    close: (code?: number, reason?: string) => ws.close(code, reason),
  };
  ws.on('open', () => adapter.onopen?.({}));
  ws.on('message', (raw) =>
    adapter.onmessage?.({
      data: typeof raw === 'string' ? raw : raw.toString('utf8'),
    }),
  );
  ws.on('close', (code, reason) =>
    adapter.onclose?.({ code, reason: reason.toString() }),
  );
  ws.on('error', (err) => adapter.onerror?.(err));
  return adapter;
}

export function createMemoryMachineCredentials(
  machineId: string,
  initialToken: string | null = null,
) {
  let token = initialToken;
  let clearedCount = 0;
  const listeners = new Set<(next: string | null) => void>();

  const store: MachineCredentialSource = {
    getSessionToken: async () => token,
    getOrCreateMachineId: async () => machineId,
    clearSessionToken: async () => {
      clearedCount += 1;
      token = null;
      for (const listener of listeners) {
        listener(null);
      }
    },
    onTokenChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    store,
    getToken: () => token,
    getClearedCount: () => clearedCount,
    setToken: (next: string | null) => {
      token = next;
      for (const listener of listeners) {
        listener(next);
      }
    },
  };
}

export function waitForClose(ws: WebSocket): Promise<number> {
  return new Promise<number>((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve(1006);
      return;
    }
    ws.once('close', (code) => resolve(code));
  });
}

export function waitForMachineFrame(
  ws: WebSocket,
  predicate: (frame: ServerToMachineFrame) => boolean,
): Promise<ServerToMachineFrame> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for machine frame'));
    }, 3000);
    const onMessage = (raw: WebSocket.RawData) => {
      const frame = JSON.parse(raw.toString()) as ServerToMachineFrame;
      if (predicate(frame)) {
        cleanup();
        resolve(frame);
      }
    };
    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      reject(
        new Error(
          `Socket closed (${code}: ${reason.toString()}) before receiving frame`,
        ),
      );
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('close', onClose);
    };
    ws.on('message', onMessage);
    ws.once('close', onClose);
  });
}

export async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

export interface AsyncGate {
  readonly entered: Promise<void>;
  readonly wait: () => Promise<void>;
  readonly markEntered: () => void;
  readonly release: () => void;
}

export function createAsyncGate(): AsyncGate {
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => {
    markEntered = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  return { entered, wait: () => gate, markEntered, release };
}

export async function sendRawMachineHello(
  machineWsUrl: string,
  ticket: string,
  machineId: string,
  cleanupSockets: WebSocket[],
  label = 'Racing Mac',
): Promise<{ ws: WebSocket; receivedAck: () => boolean }> {
  const ws = new WebSocket(`${machineWsUrl}?ticket=${encodeURIComponent(ticket)}`);
  cleanupSockets.push(ws);
  let acked = false;
  ws.on('message', (raw) => {
    if (
      (JSON.parse(raw.toString()) as ServerToMachineFrame).type ===
      'machine.hello.ack'
    ) {
      acked = true;
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(
    JSON.stringify({
      type: 'machine.hello',
      machineId,
      label,
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
    }),
  );
  return { ws, receivedAck: () => acked };
}

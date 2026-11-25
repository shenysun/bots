export interface WebSocketMessageEventLike {
  data: string | ArrayBuffer | Blob;
}

export interface WebSocketCloseEventLike {
  code?: number;
  reason?: string;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export const WS_READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const;

export interface StorageLike {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

export interface SessionTokenStore {
  get(): string | null | Promise<string | null>;
  set(token: string): void | Promise<void>;
  clear(): void | Promise<void>;
}

export interface PlatformBridge {
  fetch: typeof globalThis.fetch;
  createWebSocket: (url: string) => WebSocketLike;
  storage: StorageLike;
  randomUUID: () => string;
  sessionToken?: SessionTokenStore;
}

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

export function createBrowserPlatformBridge(): PlatformBridge {
  const browserFetch: typeof globalThis.fetch = (input, init) =>
    globalThis.fetch(input, init);

  const storage: StorageLike =
    typeof globalThis.localStorage !== 'undefined'
      ? globalThis.localStorage
      : createMemoryStorage();

  return {
    fetch: browserFetch,
    createWebSocket: (url: string) => {
      if (typeof globalThis.WebSocket === 'undefined') {
        throw new Error('Global WebSocket is not available in this environment');
      }
      return new globalThis.WebSocket(url) as unknown as WebSocketLike;
    },
    storage,
    randomUUID: () => {
      if (
        typeof globalThis.crypto !== 'undefined' &&
        typeof globalThis.crypto.randomUUID === 'function'
      ) {
        return globalThis.crypto.randomUUID();
      }
      return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    },
  };
}

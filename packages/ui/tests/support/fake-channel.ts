import {
  WS_READY_STATE,
  type PlatformBridge,
  type StorageLike,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '@bots/client-core';
import type { UserDto, WsFrame, WsReqFrame } from '@bots/protocol';

/** The one account the fake server signs in. */
export const DEV_USER: UserDto = {
  id: 'user-dev',
  email: 'dev@bots.local',
  displayName: 'Dev Explorer',
  createdAt: '2026-01-01T00:00:00.000Z',
};

/** What a server is told of the sockets opened towards it. */
export interface FakeSocketHost {
  /** A socket came up, ready to carry frames both ways. */
  opened(socket: FakeSocket): void;
  /** A socket carried a request. */
  requested(socket: FakeSocket, frame: WsReqFrame): void;
  /** A socket went down, whichever side closed it. */
  closed(socket: FakeSocket): void;
}

/**
 * The channel between one client and a fake server: the sign-in endpoints over
 * memory, and sockets whose wire is memory too.
 *
 * Nothing a client sends is answered within its own `send`. Like a real
 * transport, every frame arrives in a later turn of the event loop, so a client
 * is driven exactly as it is on the wire.
 */

/** A WebSocket whose wire is memory. */
export class FakeSocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  private ended = false;

  constructor(private readonly host: FakeSocketHost) {
    // Up in a later turn, as a handshake takes one.
    queueMicrotask(() => this.open());
  }

  /** Carries a frame to the client. */
  deliver(frame: WsFrame): void {
    if (this.isOpen()) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
  }

  send(data: string): void {
    const frame = JSON.parse(data) as WsReqFrame;
    queueMicrotask(() => {
      if (this.isOpen()) {
        this.host.requested(this, frame);
      }
    });
  }

  close(code = 1000, reason = ''): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.readyState = WS_READY_STATE.CLOSED;
    this.host.closed(this);
    this.onclose?.({ code, reason });
  }

  private isOpen(): boolean {
    return this.readyState === WS_READY_STATE.OPEN;
  }

  private open(): void {
    if (this.ended) {
      return;
    }
    this.readyState = WS_READY_STATE.OPEN;
    this.onopen?.({});
    this.host.opened(this);
  }
}

const NOT_SIGNED_IN = { error: { code: 'UNAUTHORIZED', message: 'Not logged in' } };

/** Answers the endpoints a client signs in and connects through. */
function createFakeFetch(): typeof globalThis.fetch {
  // What this one device holds: its session cookie, in effect.
  let signedIn = false;

  const respond = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  return async (input) => {
    switch (new URL(String(input)).pathname) {
      case '/healthz':
        return respond(200, { ok: true, service: 'bots-server', devLoginEnabled: true });
      case '/api/auth/me':
        return signedIn ? respond(200, { user: DEV_USER }) : respond(401, NOT_SIGNED_IN);
      case '/api/auth/dev-login':
        signedIn = true;
        return respond(200, { user: DEV_USER });
      case '/api/auth/ws-ticket':
        return signedIn
          ? respond(200, { ticket: 'fake-ws-ticket', expiresAt: new Date(Date.now() + 30_000).toISOString() })
          : respond(401, NOT_SIGNED_IN);
      case '/api/auth/logout':
        signedIn = false;
        return respond(200, { ok: true });
      default:
        return respond(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
    }
  };
}

const EMPTY_STORAGE: StorageLike = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
};

/** A bridge through which one client reaches `host` over memory. */
export function createFakeChannel(host: FakeSocketHost): PlatformBridge {
  return {
    fetch: createFakeFetch(),
    createWebSocket: () => new FakeSocket(host),
    storage: EMPTY_STORAGE,
    randomUUID: () => crypto.randomUUID(),
  };
}

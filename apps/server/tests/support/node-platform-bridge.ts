import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type {
  PlatformBridge,
  WebSocketCloseEventLike,
  WebSocketLike,
  WebSocketMessageEventLike,
} from '@bots/client-core';
import {
  WsFrameSchema,
  type WsEventFrame,
  type WsFrame,
  type WsReqFrame,
} from '@bots/protocol';

/**
 * A `PlatformBridge` for Node: real `fetch` carrying the session cookie, real
 * `ws` sockets, and ids and storage in memory.
 */
export function createNodePlatformBridge(): PlatformBridge {
  return platform(new WireLog());
}

/** The same bridge, keeping what crosses its connections for the test to read. */
export function createRecordingPlatformBridge(): RecordingPlatform {
  const wire = new WireLog();
  return { wire, bridge: platform(wire) };
}

export interface RecordingPlatform {
  readonly bridge: PlatformBridge;
  readonly wire: WireLog;
}

/** What crossed one client's connections, in the order it crossed them. */
export class WireLog {
  /** The requests the client sent, oldest first. */
  readonly requests: WsReqFrame[] = [];
  /** The events the client received, on whichever of its connections. */
  readonly events: WsEventFrame[] = [];
  /** The sockets behind its connections, oldest first. */
  readonly sockets: WebSocket[] = [];

  /** The events carrying a `seq`, each as its name and number, in order. */
  numberedEvents(): [string, number][] {
    return this.events.flatMap((frame) =>
      frame.seq === undefined ? [] : [[frame.event, frame.seq]],
    );
  }

  /** What the client asked to be subscribed to, oldest first. */
  subscriptions(): unknown[] {
    return this.requests.flatMap((frame) =>
      frame.method === 'threads.subscribe' ? [frame.params] : [],
    );
  }
}

function platform(wire: WireLog): PlatformBridge {
  const cookies = new CookieJar();
  const storageMap = new Map<string, string>();

  const nodeFetch: typeof globalThis.fetch = async (input, init) => {
    const res = await globalThis.fetch(input, {
      ...init,
      headers: cookies.addedTo(new Headers(init?.headers)),
    });
    cookies.takeFrom(res);
    return res;
  };

  return {
    fetch: nodeFetch,
    createWebSocket: (url) => {
      const socket = new WebSocket(url);
      wire.sockets.push(socket);
      return new NodeSocket(socket, wire);
    },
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
}

/** The cookies the client's connections were set, in memory. */
class CookieJar {
  private readonly cookies = new Map<string, string>();

  /** `headers` with them along. */
  addedTo(headers: Headers): Headers {
    if (this.cookies.size > 0) {
      headers.set(
        'cookie',
        [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
      );
    }
    return headers;
  }

  /** Takes in what a response set, and drops what it cleared. */
  takeFrom(res: Response): void {
    const setCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [];
    for (const raw of setCookies) {
      this.take(raw);
    }
  }

  private take(raw: string): void {
    const [pair] = raw.split(';');
    if (!pair) return;
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) return;
    const name = pair.slice(0, eqIdx).trim();
    const val = pair.slice(eqIdx + 1).trim();
    if (val === '' || raw.includes('Max-Age=0')) {
      this.cookies.delete(name);
    } else {
      this.cookies.set(name, val);
    }
  }
}

/**
 * A `ws` socket as the `WebSocketLike` a client drives, each of its frames
 * noted in the log.
 */
class NodeSocket implements WebSocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  private readonly socket: WebSocket;
  private readonly wire: WireLog;

  constructor(socket: WebSocket, wire: WireLog) {
    this.socket = socket;
    this.wire = wire;
    socket.onopen = (event) => {
      this.onopen?.(event);
    };
    socket.onmessage = (event) => {
      note(wire, event.data);
      this.onmessage?.({ data: String(event.data) });
    };
    socket.onclose = (event) => {
      this.onclose?.({ code: event.code, reason: event.reason });
    };
    socket.onerror = (event) => {
      this.onerror?.(event);
    };
  }

  get readyState(): number {
    return this.socket.readyState;
  }

  send(data: string): void {
    note(this.wire, data);
    this.socket.send(data);
  }

  close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }
}

/**
 * Puts a frame where the test can read it; anything that is not one is
 * ignored.
 */
function note(wire: WireLog, raw: unknown): void {
  const frame = frameIn(raw);
  if (frame?.type === 'req') {
    wire.requests.push(frame);
  } else if (frame?.type === 'event') {
    wire.events.push(frame);
  }
}

function frameIn(raw: unknown): WsFrame | null {
  if (typeof raw !== 'string') {
    return null;
  }
  try {
    const frame = WsFrameSchema.safeParse(JSON.parse(raw));
    return frame.success ? frame.data : null;
  } catch {
    return null;
  }
}

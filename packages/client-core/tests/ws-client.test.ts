import { describe, expect, it, vi } from 'vitest';
import {
  WS_READY_STATE,
  WsClient,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';

class MockSocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  sent: string[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    this.readyState = WS_READY_STATE.CLOSED;
    this.onclose?.({ code, reason });
  }

  simulateOpen(): void {
    this.readyState = WS_READY_STATE.OPEN;
    this.onopen?.({});
  }

  simulateMessage(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

describe('@bots/client-core WsClient', () => {
  it('correlates req/res frames and reconnects with a fresh ticket on unexpected close', async () => {
    vi.useFakeTimers();
    const sockets: MockSocket[] = [];
    let ticketCounter = 0;

    const bridge: PlatformBridge = {
      fetch: globalThis.fetch,
      createWebSocket: () => {
        const s = new MockSocket();
        sockets.push(s);
        queueMicrotask(() => s.simulateOpen());
        return s;
      },
      storage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      randomUUID: () => `id-${sockets.length}-${Math.random()}`,
    };

    const client = new WsClient({
      wsUrl: 'ws://localhost:3000/ws',
      bridge,
      getTicket: async () => `ticket-${++ticketCounter}`,
      heartbeatIntervalMs: 0,
      baseReconnectDelayMs: 50,
    });

    await client.connect();
    expect(client.getStatus()).toBe('connected');
    expect(ticketCounter).toBe(1);

    const callPromise = client.call('bots.list', {});
    const sentReq = JSON.parse(sockets[0]!.sent[0]!);
    expect(sentReq.method).toBe('bots.list');

    sockets[0]!.simulateMessage({
      type: 'res',
      id: sentReq.id,
      ok: true,
      data: { bots: [] },
    });

    const result = await callPromise;
    expect(result).toEqual({ bots: [] });

    // Unexpected drop triggers reconnect with a fresh ticket
    sockets[0]!.close(1006, 'network drop');
    expect(client.getStatus()).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(60);
    expect(ticketCounter).toBe(2);
    expect(client.getStatus()).toBe('connected');

    client.disconnect();
    expect(client.getStatus()).toBe('disconnected');
    vi.useRealTimers();
  });
});

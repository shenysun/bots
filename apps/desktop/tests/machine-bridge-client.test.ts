import { homedir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import {
  MachineBridgeClient,
  type MachineCredentialSource,
  type MachineWebSocketLike,
} from '../src/main/machine-bridge-client.js';
import {
  DesktopLifecycleController,
  type DesktopAppAdapter,
  type DesktopTrayAdapter,
  type DesktopTrayMenuItem,
  type DesktopWindowAdapter,
} from '../src/main/lifecycle-controller.js';

function createMemoryCredentialSource(initialToken: string | null = null) {
  let token = initialToken;
  let clearedCount = 0;
  const listeners = new Set<(token: string | null) => void>();

  const source: MachineCredentialSource = {
    getSessionToken: async () => token,
    getOrCreateMachineId: async () => 'machine-test-uuid',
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
    source,
    getClearedCount: () => clearedCount,
    emitToken: (next: string | null) => {
      token = next;
      for (const listener of listeners) {
        listener(next);
      }
    },
  };
}

class FakeMachineWs implements MachineWebSocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe('MachineBridgeClient', () => {
  it('connects with purpose=machine ticket, sends machine.hello, replies to ping, and syncs remoteUse', async () => {
    const creds = createMemoryCredentialSource('session-tok-1');
    const sockets: FakeMachineWs[] = [];
    const fetchCalls: Array<{ url: string; body: string | undefined }> = [];

    const client = new MachineBridgeClient({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
      credentialStore: creds.source,
      appVersion: '0.1.0',
      label: 'Unit Mac',
      platform: 'darwin',
      arch: 'arm64',
      fetchFn: (async (input, init) => {
        fetchCalls.push({
          url: String(input),
          body: typeof init?.body === 'string' ? init.body : undefined,
        });
        return new Response(JSON.stringify({ ticket: 'ticket-abc' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
      createWebSocket: (url) => {
        const ws = new FakeMachineWs(url);
        sockets.push(ws);
        return ws;
      },
    });

    client.start();
    await flushMicrotasks();

    expect(fetchCalls).toEqual([
      {
        url: 'http://127.0.0.1:3000/api/auth/ws-ticket',
        body: JSON.stringify({ purpose: 'machine' }),
      },
    ]);
    expect(sockets).toHaveLength(1);
    const ws = sockets[0]!;
    expect(ws.url).toBe('ws://127.0.0.1:3000/ws/machine?ticket=ticket-abc');

    ws.open();
    expect(JSON.parse(ws.sent[0]!)).toEqual({
      type: 'machine.hello',
      machineId: 'machine-test-uuid',
      label: 'Unit Mac',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
      defaultCwd: homedir(),
    });

    ws.receive({
      type: 'machine.hello.ack',
      generation: 1,
      machine: {
        id: 'host-1',
        machineId: 'machine-test-uuid',
        label: 'Unit Mac',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.1.0',
        remoteUseEnabled: true,
        online: true,
        lastSeenAt: '2026-11-25T00:00:00.000Z',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
      },
    });
    expect(client.getSnapshot().status).toBe('connected');
    expect(client.getSnapshot().remoteUseEnabled).toBe(true);

    // Heartbeat ping -> pong
    ws.receive({ type: 'machine.ping', ts: 12345 });
    expect(JSON.parse(ws.sent[1]!)).toEqual({
      type: 'machine.pong',
      ts: 12345,
    });

    // Local toggle -> sends machine.remoteUse.set
    expect(client.setRemoteUseEnabled(false)).toBe(true);
    expect(JSON.parse(ws.sent[2]!)).toEqual({
      type: 'machine.remoteUse.set',
      enabled: false,
    });

    // Server ack -> updates snapshot
    ws.receive({
      type: 'machine.remoteUse.updated',
      machineId: 'machine-test-uuid',
      remoteUseEnabled: false,
    });
    expect(client.getSnapshot().remoteUseEnabled).toBe(false);

    client.dispose();
  });

  it('stops and clears credentials on 401 ticket response or WS 4001 close, and reconnects with backoff otherwise', async () => {
    vi.useFakeTimers();
    try {
      const creds = createMemoryCredentialSource(null);
      const sockets: FakeMachineWs[] = [];
      let ticketStatus = 200;

      const client = new MachineBridgeClient({
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
        credentialStore: creds.source,
        appVersion: '0.1.0',
        baseReconnectDelayMs: 100,
        maxReconnectDelayMs: 500,
        random: () => 0.5,
        fetchFn: (async () =>
          new Response(
            JSON.stringify(
              ticketStatus === 200 ? { ticket: 'tok-1' } : { error: 'unauth' },
            ),
            { status: ticketStatus },
          )) as typeof fetch,
        createWebSocket: (url) => {
          const ws = new FakeMachineWs(url);
          sockets.push(ws);
          return ws;
        },
      });

      client.start();
      await flushMicrotasks();
      expect(client.getSnapshot().status).toBe('stopped');
      expect(sockets).toHaveLength(0);

      // Token arrives -> connects
      creds.emitToken('tok-session');
      await flushMicrotasks();
      expect(sockets).toHaveLength(1);
      sockets[0]!.open();

      // Transient close (1006) -> schedules reconnect
      sockets[0]!.close(1006, 'drop');
      expect(client.getSnapshot().status).toBe('reconnecting');

      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks();
      expect(sockets).toHaveLength(2);

      // Session revoked close (4001) -> clears token and stops
      sockets[1]!.close(4001, 'revoked');
      await flushMicrotasks();
      expect(creds.getClearedCount()).toBe(1);
      expect(client.getSnapshot().status).toBe('stopped');

      // 401 during ticket fetch also clears token
      ticketStatus = 401;
      creds.emitToken('tok-expired');
      await flushMicrotasks();
      expect(creds.getClearedCount()).toBe(2);
      expect(client.getSnapshot().status).toBe('stopped');

      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders Allow Remote Use checkbox in DesktopLifecycleController tray menu', async () => {
    let menuItems: readonly DesktopTrayMenuItem[] = [];
    const toggled: boolean[] = [];
    const bridgeListeners = new Set<(s: ReturnType<MachineBridgeClient['getSnapshot']>) => void>();
    let snapshot = {
      status: 'connected' as const,
      remoteUseEnabled: true,
      machine: null,
    };

    const app: DesktopAppAdapter = {
      requestSingleInstanceLock: () => true,
      quit: () => undefined,
      onReady: (h) => {
        void h();
      },
      onSecondInstance: () => undefined,
      onActivate: () => undefined,
      onBeforeQuit: () => undefined,
      onWindowAllClosed: () => undefined,
    };
    const fakeWin: DesktopWindowAdapter = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => true,
      show: () => undefined,
      hide: () => undefined,
      restore: () => undefined,
      focus: () => undefined,
      onClose: () => undefined,
      onClosed: () => undefined,
    };
    const tray: DesktopTrayAdapter = {
      setToolTip: () => undefined,
      setContextMenu: (items) => {
        menuItems = items;
      },
      onClick: () => undefined,
      destroy: () => undefined,
    };

    const controller = new DesktopLifecycleController({
      app,
      createMainWindow: async () => fakeWin,
      createTray: () => tray,
      machineBridge: {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          bridgeListeners.add(listener);
          return () => bridgeListeners.delete(listener);
        },
        setRemoteUseEnabled: (enabled) => {
          toggled.push(enabled);
          snapshot = { ...snapshot, remoteUseEnabled: enabled };
          for (const l of bridgeListeners) l(snapshot);
          return true;
        },
        dispose: () => undefined,
      },
    });

    controller.start();
    await flushMicrotasks();

    const remoteItem = menuItems.find((i) => i.id === 'remote-use');
    expect(remoteItem?.type).toBe('checkbox');
    expect(remoteItem?.checked).toBe(true);
    expect(remoteItem?.enabled).toBe(true);

    remoteItem?.onSelect?.();
    expect(toggled).toEqual([false]);
    expect(menuItems.find((i) => i.id === 'remote-use')?.checked).toBe(false);
  });

  it('forwards machine.activity.notified frames to onActivityNotified', async () => {
    const creds = createMemoryCredentialSource('session-tok-2');
    const sockets: FakeMachineWs[] = [];
    const received: unknown[] = [];

    const client = new MachineBridgeClient({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
      credentialStore: creds.source,
      appVersion: '0.1.0',
      onActivityNotified: (frame) => {
        received.push(frame);
      },
      fetchFn: (async () =>
        new Response(JSON.stringify({ ticket: 'ticket-act' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
      createWebSocket: (url) => {
        const ws = new FakeMachineWs(url);
        sockets.push(ws);
        return ws;
      },
    });

    client.start();
    await flushMicrotasks();
    const ws = sockets[0]!;
    ws.open();

    const frame = {
      type: 'machine.activity.notified',
      eventId: 'evt-42',
      kind: 'routine_failed',
      routineId: 'rt-1',
      routineName: 'Daily Digest',
      sessionId: 'bot-ops',
      summary: 'Process exited with code 1',
      occurredAt: '2026-12-23T15:00:00.000Z',
    };
    ws.receive(frame);

    expect(received).toEqual([frame]);
    client.dispose();
  });
});

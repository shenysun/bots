import { homedir } from 'node:os';
import type { DesktopHostMode } from '@bots/protocol';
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

function createMemoryCredentialSource(
  initialToken: string | null = null,
  options?: {
    getHostMode?: () => Promise<DesktopHostMode>;
  },
) {
  let token = initialToken;
  let clearedCount = 0;
  let getSessionTokenCalls = 0;
  const listeners = new Set<(token: string | null) => void>();

  const source: MachineCredentialSource = {
    getSessionToken: async () => {
      getSessionTokenCalls += 1;
      return token;
    },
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
    ...(options?.getHostMode ? { getHostMode: options.getHostMode } : {}),
  };

  return {
    source,
    getClearedCount: () => clearedCount,
    getSessionTokenCalls: () => getSessionTokenCalls,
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
  readonly closeCalls: Array<{ code: number; reason: string }> = [];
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
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

async function flushMicrotasks(): Promise<void> {
  // Drain enough microtask hops for async host-mode reads plus Node's Response.json() stream.
  for (let i = 0; i < 30; i += 1) {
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
      supportsSecretInjection: true,
      defaultCwd: homedir(),
      capabilities: ['delete_path'],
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
      hostMode: 'desktop_host' as const,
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

  it('never fetches tickets, opens sockets, or reads tokens when booted in remote_only mode', async () => {
    const creds = createMemoryCredentialSource('session-tok-remote', {
      getHostMode: async () => 'remote_only',
    });
    let fetchCount = 0;
    const sockets: FakeMachineWs[] = [];

    const client = new MachineBridgeClient({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
      credentialStore: creds.source,
      appVersion: '0.1.0',
      fetchFn: (async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({ ticket: 'should-not-run' }), {
          status: 200,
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

    expect(client.getSnapshot()).toEqual({
      status: 'stopped',
      hostMode: 'remote_only',
      remoteUseEnabled: false,
      machine: null,
    });
    expect(creds.getSessionTokenCalls()).toBe(0);
    expect(fetchCount).toBe(0);
    expect(sockets).toHaveLength(0);

    // Subsequent sign-in token arrival in remote_only also does nothing
    creds.emitToken('session-tok-later');
    await flushMicrotasks();
    expect(fetchCount).toBe(0);
    expect(sockets).toHaveLength(0);
    expect(client.getSnapshot().hostMode).toBe('remote_only');

    client.dispose();
  });

  it('gates token arrival racing with initial getHostMode and ignores stale getHostMode results after setHostMode', async () => {
    let resolveMode: ((mode: DesktopHostMode) => void) | null = null;
    const creds = createMemoryCredentialSource(null, {
      getHostMode: () =>
        new Promise<DesktopHostMode>((resolve) => {
          resolveMode = resolve;
        }),
    });
    let fetchCount = 0;
    const sockets: FakeMachineWs[] = [];

    const client = new MachineBridgeClient({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
      credentialStore: creds.source,
      appVersion: '0.1.0',
      fetchFn: (async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({ ticket: 't1' }), { status: 200 });
      }) as typeof fetch,
      createWebSocket: (url) => {
        const ws = new FakeMachineWs(url);
        sockets.push(ws);
        return ws;
      },
    });

    client.start();
    // Token arrives before initial getHostMode resolves
    creds.emitToken('racing-token');
    await flushMicrotasks();
    expect(fetchCount).toBe(0);
    expect(sockets).toHaveLength(0);

    resolveMode!('remote_only');
    await flushMicrotasks();
    expect(fetchCount).toBe(0);
    expect(sockets).toHaveLength(0);
    expect(client.getSnapshot()).toEqual({
      status: 'stopped',
      hostMode: 'remote_only',
      remoteUseEnabled: false,
      machine: null,
    });
    client.dispose();

    // Case 2: setHostMode('remote_only') wins over a stale getHostMode() resolving to 'desktop_host'
    let resolveStaleMode: ((mode: DesktopHostMode) => void) | null = null;
    const creds2 = createMemoryCredentialSource('tok-2', {
      getHostMode: () =>
        new Promise<DesktopHostMode>((resolve) => {
          resolveStaleMode = resolve;
        }),
    });
    let fetchCount2 = 0;
    const client2 = new MachineBridgeClient({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
      credentialStore: creds2.source,
      appVersion: '0.1.0',
      fetchFn: (async () => {
        fetchCount2 += 1;
        return new Response(JSON.stringify({ ticket: 't2' }), { status: 200 });
      }) as typeof fetch,
      createWebSocket: (url) => new FakeMachineWs(url),
    });

    client2.start();
    client2.setHostMode('remote_only');
    resolveStaleMode!('desktop_host');
    await flushMicrotasks();

    expect(client2.getSnapshot().hostMode).toBe('remote_only');
    expect(client2.getSnapshot().status).toBe('stopped');
    expect(fetchCount2).toBe(0);
    client2.dispose();
  });

  it('aborts in-flight ticket fetch without opening socket when switched to remote_only', async () => {
    const creds = createMemoryCredentialSource('tok-inflight');
    let resolveTicket: ((res: Response) => void) | null = null;
    const sockets: FakeMachineWs[] = [];

    const client = new MachineBridgeClient({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
      credentialStore: creds.source,
      appVersion: '0.1.0',
      fetchFn: (() =>
        new Promise<Response>((resolve) => {
          resolveTicket = resolve;
        })) as typeof fetch,
      createWebSocket: (url) => {
        const ws = new FakeMachineWs(url);
        sockets.push(ws);
        return ws;
      },
    });

    client.start();
    await flushMicrotasks();
    expect(resolveTicket).not.toBeNull();

    client.setHostMode('remote_only');
    resolveTicket!(
      new Response(JSON.stringify({ ticket: 'late-ticket' }), { status: 200 }),
    );
    await flushMicrotasks();

    expect(sockets).toHaveLength(0);
    expect(creds.getClearedCount()).toBe(0);
    expect(client.getSnapshot()).toEqual({
      status: 'stopped',
      hostMode: 'remote_only',
      remoteUseEnabled: false,
      machine: null,
    });
    client.dispose();
  });

  it('cancels and invalidates pending reconnect timers when switched to remote_only', async () => {
    vi.useFakeTimers();
    try {
      const creds = createMemoryCredentialSource('tok-reconnect');
      let fetchCount = 0;
      const sockets: FakeMachineWs[] = [];

      const client = new MachineBridgeClient({
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
        credentialStore: creds.source,
        appVersion: '0.1.0',
        baseReconnectDelayMs: 100,
        maxReconnectDelayMs: 500,
        random: () => 0.5,
        fetchFn: (async () => {
          fetchCount += 1;
          return new Response(JSON.stringify({ ticket: `t-${fetchCount}` }), {
            status: 200,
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
      expect(sockets).toHaveLength(1);
      sockets[0]!.open();
      sockets[0]!.close(1006, 'network drop');
      expect(client.getSnapshot().status).toBe('reconnecting');

      const tokenCallsBefore = creds.getSessionTokenCalls();
      client.setHostMode('remote_only');
      await vi.advanceTimersByTimeAsync(1_000);
      await flushMicrotasks();

      expect(creds.getSessionTokenCalls()).toBe(tokenCallsBefore);
      expect(fetchCount).toBe(1);
      expect(sockets).toHaveLength(1);
      expect(client.getSnapshot()).toEqual({
        status: 'stopped',
        hostMode: 'remote_only',
        remoteUseEnabled: false,
        machine: null,
      });
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tears down active connection with code 1000, aborts in-flight calls synchronously, preserves token, and reconnects preserving server remoteUseEnabled', async () => {
    const creds = createMemoryCredentialSource('tok-live');
    const sockets: FakeMachineWs[] = [];
    let activeSignal: AbortSignal | null = null;
    let ticketSeq = 0;

    const client = new MachineBridgeClient({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
      credentialStore: creds.source,
      appVersion: '0.1.0',
      toolHandler: (_tool, _args, ctx) => {
        activeSignal = ctx.signal;
        return new Promise(() => undefined);
      },
      fetchFn: (async () => {
        ticketSeq += 1;
        return new Response(JSON.stringify({ ticket: `ticket-${ticketSeq}` }), {
          status: 200,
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
    const ws1 = sockets[0]!;
    ws1.open();
    ws1.receive({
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

    // Dispatch an in-flight local tool call
    ws1.receive({
      type: 'machine.call',
      callId: 'call-live-1',
      generation: 1,
      tool: 'shell',
      args: { command: 'sleep 60' },
    });
    expect(activeSignal).not.toBeNull();
    expect(activeSignal!.aborted).toBe(false);

    // Live switch desktop_host -> remote_only
    const snapshots: Array<ReturnType<MachineBridgeClient['getSnapshot']>> = [];
    client.subscribe((s) => snapshots.push(s));
    client.setHostMode('remote_only');

    // Synchronous abort + clean close 1000 + token preserved
    expect(activeSignal!.aborted).toBe(true);
    expect(ws1.closeCalls).toEqual([{ code: 1000, reason: 'Bridge stopped' }]);
    expect(creds.getClearedCount()).toBe(0);
    expect(client.getSnapshot()).toEqual({
      status: 'stopped',
      hostMode: 'remote_only',
      remoteUseEnabled: false,
      machine: null,
    });
    expect(snapshots.at(-1)).toEqual({
      status: 'stopped',
      hostMode: 'remote_only',
      remoteUseEnabled: false,
      machine: null,
    });

    // Live switch remote_only -> desktop_host immediately reconnects and preserves server remoteUseEnabled: false
    client.setHostMode('desktop_host');
    await flushMicrotasks();
    expect(sockets).toHaveLength(2);
    const ws2 = sockets[1]!;
    ws2.open();
    ws2.receive({
      type: 'machine.hello.ack',
      generation: 2,
      machine: {
        id: 'host-1',
        machineId: 'machine-test-uuid',
        label: 'Unit Mac',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.1.0',
        remoteUseEnabled: false,
        online: true,
        lastSeenAt: '2026-11-25T00:01:00.000Z',
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:01:00.000Z',
      },
    });

    expect(client.getSnapshot()).toMatchObject({
      status: 'connected',
      hostMode: 'desktop_host',
      remoteUseEnabled: false,
    });
    expect(client.getSnapshot().machine?.remoteUseEnabled).toBe(false);

    client.dispose();
  });

  it('fails closed when getHostMode rejects and recovers via retry or setHostMode', async () => {
    let failRead = true;
    const creds = createMemoryCredentialSource('tok-fail-closed', {
      getHostMode: async () => {
        if (failRead) throw new Error('disk unavailable');
        return 'desktop_host';
      },
    });
    let fetchCount = 0;
    const sockets: FakeMachineWs[] = [];
    const makeClient = (source: MachineCredentialSource) =>
      new MachineBridgeClient({
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
        credentialStore: source,
        appVersion: '0.1.0',
        fetchFn: (async () => {
          fetchCount += 1;
          return new Response(JSON.stringify({ ticket: `t-${fetchCount}` }), { status: 200 });
        }) as typeof fetch,
        createWebSocket: (url) => {
          const ws = new FakeMachineWs(url);
          sockets.push(ws);
          return ws;
        },
      });

    // Reject during start() and token arrival -> zero token reads, ticket fetches, or WS opens
    const client1 = makeClient(creds.source);
    client1.start();
    await flushMicrotasks();
    creds.emitToken('tok-fail-closed');
    await flushMicrotasks();
    expect(creds.getSessionTokenCalls()).toBe(0);
    expect(fetchCount).toBe(0);
    expect(sockets).toHaveLength(0);

    // Recovery path A: subsequent successful getHostMode() retry on token arrival
    failRead = false;
    creds.emitToken('tok-retry-ok');
    await vi.waitFor(() => {
      expect(fetchCount).toBe(1);
      expect(sockets).toHaveLength(1);
    });
    client1.dispose();

    // Recovery path B: explicit setHostMode('desktop_host') after getHostMode() failure
    const creds2 = createMemoryCredentialSource('tok-setmode', {
      getHostMode: async () => {
        throw new Error('disk unavailable');
      },
    });
    const client2 = makeClient(creds2.source);
    client2.start();
    await flushMicrotasks();
    expect(creds2.getSessionTokenCalls()).toBe(0);
    expect(fetchCount).toBe(1);

    client2.setHostMode('desktop_host');
    await vi.waitFor(() => {
      expect(fetchCount).toBe(2);
      expect(sockets).toHaveLength(2);
    });
    client2.dispose();
  });
});

import {
  type BrowserLiveFrameMeta,
  type HandoffRegistryEntry,
} from '@bots/protocol';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { WsTicketStore } from '../src/auth/ws-ticket-store.js';
import {
  BrowserLiveSessionManager,
  type HandoffLookup,
} from '../src/execution/browser-live-session-manager.js';
import type { CloudSandboxManager } from '../src/execution/cloud-sandbox-manager.js';
import { FakeSandboxClock } from '../src/execution/sandbox-idle-scheduler.js';
import type {
  SandboxInstance,
  SandboxStreamingCommandHandle,
  SandboxStreamingCommandOptions,
} from '../src/execution/types.js';

const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01,
  0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
]);

function makeFrameMeta(seq: number): BrowserLiveFrameMeta {
  return {
    seq,
    timestampMs: 1700000000000 + seq,
    width: 1,
    height: 1,
    offsetTop: 0,
    pageScaleFactor: 1,
    deviceWidth: 1280,
    deviceHeight: 720,
    url: 'https://example.com',
    title: 'Example',
    tabId: 'tab-1',
    mode: 'takeover',
    jpegByteLength: TINY_JPEG.byteLength,
  };
}

class FakeWebSocket extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: Array<string | Buffer | Uint8Array> = [];
  closeCalls: Array<{ code: number; reason: string }> = [];
  sendHandler?: (
    data: string | Buffer | Uint8Array,
    cb?: (err?: Error) => void,
  ) => void;

  send(
    data: string | Buffer | Uint8Array,
    cb?: (err?: Error) => void,
  ): void {
    if (this.sendHandler) {
      this.sendHandler(data, cb);
      return;
    }
    this.sent.push(data);
    cb?.();
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === this.CLOSED || this.readyState === this.CLOSING) {
      return;
    }
    this.readyState = this.CLOSED;
    this.closeCalls.push({ code, reason });
    // Note: intentionally do NOT auto-emit 'close' so tests can simulate delayed close events.
  }

  emitMessage(payload: Record<string, unknown>): void {
    this.emit('message', Buffer.from(JSON.stringify(payload), 'utf8'), false);
  }
}

interface FakeBridgeRecord {
  readonly sentInputs: string[];
  killCount: number;
  closeInputCount: number;
  onStdout?: (chunk: string) => void | Promise<void>;
  resolveWait: (result: { exitCode: number }) => void;
  rejectWait: (err: Error) => void;
  killGate?: Promise<void>;
}

function createTestHarness(options?: {
  idleTimeoutMs?: number;
  maxLeaseMs?: number;
  maxBufferedAmountBytes?: number;
  maxLineBytes?: number;
  maxInputCommandsPerSecond?: number;
}) {
  const clock = new FakeSandboxClock();
  const wsTicketStore = new WsTicketStore();
  const handoffs = new Map<string, HandoffRegistryEntry>();
  const handoffLookup: HandoffLookup = {
    getByApprovalId: (id) => handoffs.get(id),
  };

  const bridges: FakeBridgeRecord[] = [];
  let acquireCount = 0;
  let releaseCount = 0;
  let activeLeases = 0;

  const cloudSandboxManager = {
    async acquireStreamingInstance() {
      acquireCount += 1;
      activeLeases += 1;
      let released = false;
      const instance: Partial<SandboxInstance> = {
        sandboxId: 'sbx-hardening',
        async startStreamingCommand(
          _command: string,
          opts: SandboxStreamingCommandOptions,
        ): Promise<SandboxStreamingCommandHandle> {
          let resolveWait!: (r: { exitCode: number }) => void;
          let rejectWait!: (e: Error) => void;
          const waitPromise = new Promise<{ exitCode: number }>((res, rej) => {
            resolveWait = res;
            rejectWait = rej;
          });
          const record: FakeBridgeRecord = {
            sentInputs: [],
            killCount: 0,
            closeInputCount: 0,
            onStdout: opts.onStdout,
            resolveWait,
            rejectWait,
          };
          bridges.push(record);
          return {
            pid: bridges.length,
            async sendInput(data: string) {
              record.sentInputs.push(data);
            },
            async closeInput() {
              record.closeInputCount += 1;
            },
            async kill() {
              record.killCount += 1;
              if (record.killGate) {
                await record.killGate;
              }
            },
            async wait() {
              return waitPromise;
            },
          };
        },
      };
      return {
        instance: instance as SandboxInstance,
        release() {
          if (released) return;
          released = true;
          releaseCount += 1;
          activeLeases -= 1;
        },
      };
    },
    getTargetForBot() {
      return {
        async browserScreenshot() {
          return {
            url: 'https://example.com/fallback',
            title: 'Fallback',
            mimeType: 'image/jpeg' as const,
            base64: TINY_JPEG.toString('base64'),
            width: 1,
            height: 1,
          };
        },
      };
    },
  } as unknown as CloudSandboxManager;

  const manager = new BrowserLiveSessionManager({
    wsTicketStore,
    cloudSandboxManager,
    handoffLookup,
    clock,
    idleTimeoutMs: options?.idleTimeoutMs ?? 5 * 60 * 1000,
    maxLeaseMs: options?.maxLeaseMs ?? 10 * 60 * 1000,
    ...(options?.maxBufferedAmountBytes !== undefined
      ? { maxBufferedAmountBytes: options.maxBufferedAmountBytes }
      : {}),
    ...(options?.maxLineBytes !== undefined
      ? { maxLineBytes: options.maxLineBytes }
      : {}),
    ...(options?.maxInputCommandsPerSecond !== undefined
      ? { maxInputCommandsPerSecond: options.maxInputCommandsPerSecond }
      : {}),
  });

  function registerHandoff(overrides?: Partial<HandoffRegistryEntry>): HandoffRegistryEntry {
    const entry: HandoffRegistryEntry = {
      userId: 'user-1',
      threadId: 'thread-1',
      runId: 'run-1',
      botId: 'bot-1',
      approvalId: 'approval-1',
      liveSessionId: 'live-1',
      tabId: 'tab-1',
      expiresAt: new Date(clock.now() + 10 * 60 * 1000).toISOString(),
      ...overrides,
    };
    handoffs.set(entry.approvalId, entry);
    return entry;
  }

  return {
    clock,
    wsTicketStore,
    handoffs,
    bridges,
    manager,
    registerHandoff,
    getAcquireCount: () => acquireCount,
    getReleaseCount: () => releaseCount,
    getActiveLeases: () => activeLeases,
  };
}

function makeTicketPayload(
  overrides?: Partial<{
    userId: string;
    authSessionId: string;
    threadId: string;
    approvalId: string;
    liveSessionId: string;
    mode: 'view' | 'takeover';
  }>,
) {
  return {
    purpose: 'browser_live' as const,
    userId: 'user-1',
    authSessionId: 'auth-1',
    threadId: 'thread-1',
    approvalId: 'approval-1',
    liveSessionId: 'live-1',
    mode: 'takeover' as const,
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  };
}

describe('BrowserLiveSessionManager hardening (#100)', () => {
  it('fences delayed close/error from stale viewer and prevents superseded viewer from overwriting newer replacement', async () => {
    const h = createTestHarness();
    h.registerHandoff();

    const ws1 = new FakeWebSocket();
    const ws2 = new FakeWebSocket();
    const ws3 = new FakeWebSocket();
    // Mirror gateway.ts: every upgraded socket has a fallback error listener.
    ws1.on('error', () => undefined);
    ws2.on('error', () => undefined);
    ws3.on('error', () => undefined);

    await h.manager.attachSocket(ws1 as unknown as WebSocket, makeTicketPayload());
    expect(h.manager.getActiveSessionCount()).toBe(1);
    expect(h.getActiveLeases()).toBe(1);

    // Hold ws1's bridge kill so ws2 is suspended while replacing ws1.
    let releaseKill1!: () => void;
    h.bridges[0]!.killGate = new Promise<void>((res) => {
      releaseKill1 = res;
    });

    const attach2 = h.manager.attachSocket(
      ws2 as unknown as WebSocket,
      makeTicketPayload({ authSessionId: 'auth-2' }),
    );
    // While ws2 is waiting for ws1 teardown, ws3 supersedes both!
    const attach3 = h.manager.attachSocket(
      ws3 as unknown as WebSocket,
      makeTicketPayload({ authSessionId: 'auth-3' }),
    );

    releaseKill1();
    await Promise.all([attach2, attach3]);

    // ws1 and ws2 were closed with 4009 (replaced), ws3 stays active with 1 lease.
    expect(ws1.closeCalls[0]?.code).toBe(4009);
    expect(ws2.closeCalls[0]?.code).toBe(4009);
    expect(ws3.closeCalls).toHaveLength(0);
    expect(h.manager.getActiveSessionCount()).toBe(1);
    expect(h.getActiveLeases()).toBe(1);

    // Delayed close & error from stale ws1 and ws2 MUST NOT disturb ws3.
    ws1.emit('close');
    ws1.emit('error', new Error('late socket error'));
    ws2.emit('close');
    ws2.emit('error', new Error('late socket error'));
    await new Promise((r) => setTimeout(r, 10));

    expect(ws3.closeCalls).toHaveLength(0);
    expect(h.manager.getActiveSessionCount()).toBe(1);
    expect(h.getActiveLeases()).toBe(1);
    // ws1's bridge was killed once; ws3's bridge was not killed.
    expect(h.bridges[0]!.killCount).toBe(1);
    expect(h.bridges[h.bridges.length - 1]!.killCount).toBe(0);

    await h.manager.dispose();
    expect(h.manager.getActiveSessionCount()).toBe(0);
    expect(h.getActiveLeases()).toBe(0);
  });

  it('sends Page.screencastFrameAck only after WS send callback completes and disconnects slow clients when bufferedAmount exceeds threshold', async () => {
    const h = createTestHarness({ maxBufferedAmountBytes: 1024 });
    h.registerHandoff();

    const ws = new FakeWebSocket();
    const pendingCallbacks: Array<(err?: Error) => void> = [];
    ws.sendHandler = (data, cb) => {
      ws.sent.push(data);
      if (cb) pendingCallbacks.push(cb);
    };

    await h.manager.attachSocket(ws as unknown as WebSocket, makeTicketPayload());
    const bridge = h.bridges[0]!;

    // Emit frame 0: ack must NOT be sent until WS send callback fires.
    await bridge.onStdout?.(
      `${JSON.stringify({
        type: 'frame',
        meta: makeFrameMeta(0),
        dataBase64: TINY_JPEG.toString('base64'),
      })}\n`,
    );
    expect(ws.sent).toHaveLength(1);
    expect(bridge.sentInputs.some((s) => s.includes('"type":"ack"'))).toBe(false);

    // Complete WS send callback -> now ack is sent!
    pendingCallbacks.shift()?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(
      bridge.sentInputs.some((s) => s.includes('"type":"ack","seq":0')),
    ).toBe(true);

    // Simulate slow client: bufferedAmount exceeds threshold -> disconnect cleanly without acking frame 1.
    ws.bufferedAmount = 2048;
    await bridge.onStdout?.(
      `${JSON.stringify({
        type: 'frame',
        meta: makeFrameMeta(1),
        dataBase64: TINY_JPEG.toString('base64'),
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(
      bridge.sentInputs.some((s) => s.includes('"type":"ack","seq":1')),
    ).toBe(false);
    expect(ws.closeCalls).toHaveLength(1);
    expect(h.manager.getActiveSessionCount()).toBe(0);
    expect(h.getActiveLeases()).toBe(0);
  });

  it('handles fragmented/coalesced JSONL lines and closes cleanly when max line length is exceeded', async () => {
    const h = createTestHarness({ maxLineBytes: 512 });
    h.registerHandoff();

    const ws = new FakeWebSocket();
    await h.manager.attachSocket(ws as unknown as WebSocket, makeTicketPayload());
    const bridge = h.bridges[0]!;

    const readyJson = JSON.stringify({
      type: 'ready',
      liveSessionId: 'live-1',
      tabId: 'tab-1',
      url: 'https://example.com',
      title: '你好世界',
      mode: 'takeover',
    });
    const modeJson = JSON.stringify({
      type: 'frame',
      meta: makeFrameMeta(0),
      dataBase64: TINY_JPEG.toString('base64'),
    });

    // Split across arbitrary boundaries and coalesce end of ready + start of frame.
    await bridge.onStdout?.(readyJson.slice(0, 15));
    await bridge.onStdout?.(readyJson.slice(15) + '\n' + modeJson.slice(0, 20));
    await bridge.onStdout?.(modeJson.slice(20) + '\n');
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.sent.length).toBe(2);
    expect(JSON.parse(String(ws.sent[0]))).toMatchObject({
      type: 'ready',
      title: '你好世界',
    });

    // Exceed max line length without newline -> closes session and releases lease.
    await bridge.onStdout?.('x'.repeat(600));
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.closeCalls).toHaveLength(1);
    expect(h.manager.getActiveSessionCount()).toBe(0);
    expect(h.getActiveLeases()).toBe(0);
  });

  it('rate-limits excessive incoming client input bursts without forwarding them to bridge', async () => {
    const h = createTestHarness({ maxInputCommandsPerSecond: 3 });
    h.registerHandoff();

    const ws = new FakeWebSocket();
    await h.manager.attachSocket(ws as unknown as WebSocket, makeTicketPayload());
    const bridge = h.bridges[0]!;

    for (let i = 0; i < 6; i += 1) {
      ws.emitMessage({ type: 'input_text', text: `ch-${i}` });
    }
    await new Promise((r) => setTimeout(r, 10));

    const forwarded = bridge.sentInputs
      .map((s) => JSON.parse(s) as { type: string; text?: string })
      .filter((c) => c.type === 'input_text');
    expect(forwarded).toHaveLength(3);

    const rejected = ws.sent
      .map((s) => JSON.parse(String(s)) as { type: string; code?: string })
      .filter((m) => m.type === 'input_rejected');
    expect(rejected).toHaveLength(3);
    expect(rejected.every((r) => r.code === 'RATE_LIMITED')).toBe(true);

    // After 1 second passes, rate window resets and input is accepted again.
    await h.clock.advanceBy(1000);
    ws.emitMessage({ type: 'input_text', text: 'after-reset' });
    await new Promise((r) => setTimeout(r, 10));
    expect(bridge.sentInputs.some((s) => s.includes('after-reset'))).toBe(true);

    await h.manager.dispose();
  });

  it('keeps currentMode as view and forwards BROWSER_TAKEOVER_ACTIVE when daemon rejects set_mode', async () => {
    const h = createTestHarness();
    h.registerHandoff({ approvalId: 'app-lock', liveSessionId: 'live-lock' });
    const ws = new FakeWebSocket();
    await h.manager.attachSocket(
      ws as unknown as WebSocket,
      makeTicketPayload({ approvalId: 'app-lock', liveSessionId: 'live-lock', mode: 'view' }),
    );
    const bridge = h.bridges[0]!;

    ws.emitMessage({ type: 'set_mode', mode: 'takeover' });
    await new Promise((r) => setTimeout(r, 10));
    expect(bridge.sentInputs.some((s) => s.includes('"type":"set_mode","mode":"takeover"'))).toBe(true);
    expect(ws.sent.map((s) => JSON.parse(String(s))).filter((m) => m.type === 'mode')).toHaveLength(0);

    await bridge.onStdout?.(
      `${JSON.stringify({ type: 'error', fatal: false, code: 'BROWSER_TAKEOVER_ACTIVE', message: 'Tab is locked.' })}\n`,
    );
    ws.emitMessage({ type: 'input_text', text: 'must-be-blocked' });
    await new Promise((r) => setTimeout(r, 10));

    const rejected = ws.sent
      .map((s) => JSON.parse(String(s)) as { type: string; code?: string })
      .filter((m) => m.type === 'input_rejected');
    expect(rejected).toEqual([
      { type: 'input_rejected', code: 'BROWSER_TAKEOVER_ACTIVE', message: 'Tab is locked.' },
      { type: 'input_rejected', code: 'VIEW_MODE_READ_ONLY', message: 'Input rejected while live view is in view mode.' },
    ]);
    expect(bridge.sentInputs.some((s) => s.includes('must-be-blocked'))).toBe(false);
    await h.manager.dispose();
  });

  it('keeps session entry registered until async teardown finishes so concurrent closers await it', async () => {
    const h = createTestHarness();
    h.registerHandoff({ approvalId: 'app-gate', liveSessionId: 'live-gate' });
    const ws = new FakeWebSocket();
    await h.manager.attachSocket(
      ws as unknown as WebSocket,
      makeTicketPayload({ approvalId: 'app-gate', liveSessionId: 'live-gate' }),
    );
    const bridge = h.bridges[0]!;

    let releaseKill!: () => void;
    bridge.killGate = new Promise<void>((resolve) => {
      releaseKill = resolve;
    });

    let firstDone = false;
    let secondDone = false;
    const first = h.manager.closeByLiveSessionId('live-gate', 'first').then(() => {
      firstDone = true;
    });
    const second = h.manager.revokeByAuthSessionId('auth-1', 'second').then(() => {
      secondDone = true;
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(h.manager.getActiveSessionCount()).toBe(1);
    expect(firstDone).toBe(false);
    expect(secondDone).toBe(false);

    releaseKill();
    await Promise.all([first, second]);
    expect(firstDone).toBe(true);
    expect(secondDone).toBe(true);
    expect(h.manager.getActiveSessionCount()).toBe(0);
    expect(bridge.killCount).toBe(1);
  });

  it('tears down cleanly and idempotently on closeByApprovalId, closeByLiveSessionId, and bridge exit', async () => {
    const h = createTestHarness();
    h.registerHandoff({ approvalId: 'app-a', liveSessionId: 'live-a' });
    const wsA = new FakeWebSocket();
    await h.manager.attachSocket(
      wsA as unknown as WebSocket,
      makeTicketPayload({ approvalId: 'app-a', liveSessionId: 'live-a' }),
    );
    const bridgeA = h.bridges[0]!;

    // Concurrent calls to closeByApprovalId, closeByLiveSessionId, and socket close -> release & kill exactly once.
    await Promise.all([
      h.manager.closeByApprovalId('app-a', 'Handoff denied', 4000),
      h.manager.closeByLiveSessionId('live-a', 'Handoff cancelled', 4000),
      (async () => wsA.emit('close'))(),
    ]);
    expect(bridgeA.killCount).toBe(1);
    expect(h.getReleaseCount()).toBe(1);
    expect(h.manager.getActiveSessionCount()).toBe(0);

    // Bridge exit without stopped event also tears down socket and releases lease once.
    h.registerHandoff({ approvalId: 'app-b', liveSessionId: 'live-b' });
    const wsB = new FakeWebSocket();
    await h.manager.attachSocket(
      wsB as unknown as WebSocket,
      makeTicketPayload({ approvalId: 'app-b', liveSessionId: 'live-b' }),
    );
    const bridgeB = h.bridges[1]!;
    bridgeB.resolveWait({ exitCode: 137 });
    await new Promise((r) => setTimeout(r, 10));

    expect(wsB.closeCalls).toHaveLength(1);
    expect(bridgeB.killCount).toBe(1);
    expect(h.getReleaseCount()).toBe(2);
    expect(h.getActiveLeases()).toBe(0);
  });
});

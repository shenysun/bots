import {
  BROWSER_LIVE_WS_PATH,
  decodeBrowserLiveFrameEnvelope,
  type BrowserLiveFrameMeta,
  type HandoffRegistryEntry,
} from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildServer } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import type { HandoffLookup } from '../src/execution/browser-live-session-manager.js';
import { FakeSandboxClock } from '../src/execution/sandbox-idle-scheduler.js';
import type {
  SandboxCommandOptions,
  SandboxCommandResult,
  SandboxDriver,
  SandboxFileEntry,
  SandboxInstance,
  SandboxStreamingCommandHandle,
  SandboxStreamingCommandOptions,
} from '../src/execution/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01,
  0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
]);

function makeTestEnv() {
  return parseServerEnv({
    NODE_ENV: 'test',
    PORT: '0',
    SESSION_SECRET: 'test-session-secret-that-is-long-enough-1234',
    ENABLE_DEV_LOGIN: 'true',
    BOTS_SANDBOX_IDLE_TIMEOUT_MS: '1000',
  });
}

class FakeStreamingSandboxInstance implements SandboxInstance {
  readonly sandboxId = 'sbx-live-test';
  readonly sentInputs: string[] = [];
  killed = false;
  paused = false;
  failStreaming = false;
  screenshotPayload: Record<string, unknown> = {
    url: 'https://example.com/fallback',
    title: 'Fallback Page',
    mimeType: 'image/jpeg',
    base64: TINY_JPEG.toString('base64'),
    width: 1,
    height: 1,
  };
  private onStdout?: (chunk: string) => void | Promise<void>;

  async runCommand(
    _command: string,
    _options: SandboxCommandOptions,
  ): Promise<SandboxCommandResult> {
    return {
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, result: this.screenshotPayload }),
      stderr: '',
    };
  }

  async startStreamingCommand(
    _command: string,
    options: SandboxStreamingCommandOptions,
  ): Promise<SandboxStreamingCommandHandle> {
    if (this.failStreaming) {
      throw new Error('Bridge spawn failed');
    }
    this.onStdout = options.onStdout;
    const self = this;
    let resolveExit!: (result: { exitCode: number }) => void;
    const exitPromise = new Promise<{ exitCode: number }>((resolve) => {
      resolveExit = resolve;
    });
    return {
      pid: 99,
      async sendInput(data: string) {
        self.sentInputs.push(data);
        if (data.includes('"type":"start"')) {
          await self.onStdout?.(
            `${JSON.stringify({
              type: 'ready',
              liveSessionId: 'live-1',
              tabId: 'tab-1',
              url: 'https://example.com/login',
              title: 'Login',
              mode: 'view',
            })}\n`,
          );
          const meta: BrowserLiveFrameMeta = {
            seq: 0,
            timestampMs: 1700000000000,
            width: 1,
            height: 1,
            offsetTop: 0,
            pageScaleFactor: 1,
            deviceWidth: 1280,
            deviceHeight: 720,
            url: 'https://example.com/login',
            title: 'Login',
            tabId: 'tab-1',
            mode: 'view',
            jpegByteLength: TINY_JPEG.byteLength,
          };
          await self.onStdout?.(
            `${JSON.stringify({
              type: 'frame',
              meta,
              dataBase64: TINY_JPEG.toString('base64'),
            })}\n`,
          );
          return;
        }
        try {
          const parsed = JSON.parse(data) as { type?: string; mode?: string };
          if (parsed.type === 'set_mode' && (parsed.mode === 'view' || parsed.mode === 'takeover')) {
            await self.onStdout?.(`${JSON.stringify({ type: 'mode', mode: parsed.mode })}\n`);
          }
        } catch { /* ignore non-JSON test input */ }
      },
      async closeInput() {},
      async kill() {
        self.killed = true;
        resolveExit({ exitCode: 0 });
      },
      async wait() {
        return exitPromise;
      },
    };
  }

  async readFileText(): Promise<string> {
    return '';
  }
  async writeFileText(): Promise<void> {}
  async makeDir(): Promise<void> {}
  async listEntries(): Promise<SandboxFileEntry[]> {
    return [];
  }
  async exists(targetPath: string): Promise<boolean> {
    return (
      targetPath.includes('browser-client.mjs') ||
      targetPath.includes('egress-guard.mjs')
    );
  }
  async pause(): Promise<void> {
    this.paused = true;
  }
  async kill(): Promise<void> {
    this.killed = true;
  }
}

function createFakeDriver(instance: FakeStreamingSandboxInstance): SandboxDriver {
  return {
    async createSandbox() {
      return instance;
    },
    async connectSandbox() {
      return instance;
    },
  };
}

async function openClientWs(
  baseUrl: string,
  ticket: string,
): Promise<WebSocket> {
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/ws?ticket=${encodeURIComponent(ticket)}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function sendRpc(
  ws: WebSocket,
  id: string,
  method: string,
  params: Record<string, unknown>,
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } }> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (msg.type === 'res' && msg.id === id) {
        ws.off('message', onMessage);
        resolve(msg as never);
      }
    };
    ws.on('message', onMessage);
    ws.once('error', reject);
    ws.send(JSON.stringify({ type: 'req', id, method, params }));
  });
}

describe('browser-live session seam', () => {
  it('enforces ownership, burns tickets single-use, streams binary JPEG frames, blocks sandbox idle pause, and revokes on logout', async () => {
    const repository = new InMemoryBotsRepository();
    const clock = new FakeSandboxClock();
    const instance = new FakeStreamingSandboxInstance();
    const handoffs = new Map<string, HandoffRegistryEntry>();
    const handoffLookup: HandoffLookup = {
      getByApprovalId: (id) => handoffs.get(id),
    };

    const server = await buildServer({
      env: makeTestEnv(),
      repository,
      sandboxDriver: createFakeDriver(instance),
      sandboxClock: clock,
      handoffLookup,
    });
    const baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });

    try {
      const loginRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/dev-login',
      });
      const { user, sessionToken } = loginRes.json() as {
        user: { id: string };
        sessionToken: string;
      };
      const bots = await repository.listBotsByUserId(user.id);
      const botId = bots[0]!.id;

      handoffs.set('approval-1', {
        userId: user.id,
        threadId: botId,
        runId: 'run-1',
        botId,
        approvalId: 'approval-1',
        liveSessionId: 'live-1',
        tabId: 'tab-1',
        expiresAt: new Date(clock.now() + 10 * 60 * 1000).toISOString(),
      });

      const wsTicketRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: { authorization: `Bearer ${sessionToken}` },
        payload: { purpose: 'client' },
      });
      const { ticket: clientTicket } = wsTicketRes.json() as { ticket: string };
      const clientWs = await openClientWs(baseUrl, clientTicket);

      // Missing approval -> NOT_FOUND
      const missingRes = await sendRpc(clientWs, 'r1', 'browserLive.open', {
        threadId: botId,
        approvalId: 'unknown',
        mode: 'view',
      });
      expect(missingRes.ok).toBe(false);
      expect(missingRes.error?.code).toBe('NOT_FOUND');

      // Wrong thread -> FORBIDDEN
      const forbiddenRes = await sendRpc(clientWs, 'r2', 'browserLive.open', {
        threadId: 'other-thread',
        approvalId: 'approval-1',
        mode: 'view',
      });
      expect(forbiddenRes.ok).toBe(false);
      expect(forbiddenRes.error?.code).toBe('FORBIDDEN');

      // Wrong user -> FORBIDDEN
      const otherRegister = await server.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'other-viewer@example.com',
          password: 'StrongPassword123!',
          displayName: 'Other Viewer',
        },
      });
      const { sessionToken: otherSessionToken } = otherRegister.json() as {
        sessionToken: string;
      };
      const otherTicketRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: { authorization: `Bearer ${otherSessionToken}` },
        payload: { purpose: 'client' },
      });
      const otherClientWs = await openClientWs(
        baseUrl,
        (otherTicketRes.json() as { ticket: string }).ticket,
      );
      const wrongUserRes = await sendRpc(otherClientWs, 'r2b', 'browserLive.open', {
        threadId: botId,
        approvalId: 'approval-1',
        mode: 'view',
      });
      expect(wrongUserRes.ok).toBe(false);
      expect(wrongUserRes.error?.code).toBe('FORBIDDEN');
      otherClientWs.close();

      // Valid open -> mints browser_live ticket
      const openRes = await sendRpc(clientWs, 'r3', 'browserLive.open', {
        threadId: botId,
        approvalId: 'approval-1',
        mode: 'view',
      });
      expect(openRes.ok).toBe(true);
      const liveTicket = openRes.data!.ticket as string;
      expect(openRes.data!.wsPath).toBe(BROWSER_LIVE_WS_PATH);

      // Connect to /ws/browser-live and receive ready + binary frame
      const liveUrl = `${baseUrl.replace(/^http/, 'ws')}${BROWSER_LIVE_WS_PATH}?ticket=${encodeURIComponent(liveTicket)}`;
      const liveWs = new WebSocket(liveUrl);

      const receivedJson: Array<Record<string, unknown>> = [];
      const receivedFrames: Uint8Array[] = [];
      await new Promise<void>((resolve, reject) => {
        liveWs.on('message', (data, isBinary) => {
          if (isBinary) {
            receivedFrames.push(new Uint8Array(data as Buffer));
            resolve();
            return;
          }
          receivedJson.push(JSON.parse(data.toString('utf8')));
        });
        liveWs.once('error', reject);
      });

      expect(receivedJson[0]).toMatchObject({
        type: 'ready',
        liveSessionId: 'live-1',
        tabId: 'tab-1',
      });
      expect(receivedFrames).toHaveLength(1);
      const decoded = decodeBrowserLiveFrameEnvelope(receivedFrames[0]!);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) {
        expect(decoded.meta.seq).toBe(0);
        expect(Buffer.from(decoded.jpeg).equals(TINY_JPEG)).toBe(true);
      }

      // Bridge received start + ack commands
      expect(instance.sentInputs.some((s) => s.includes('"type":"start"'))).toBe(true);
      expect(instance.sentInputs.some((s) => s.includes('"type":"ack","seq":0'))).toBe(true);

      // Reusing same ticket fails with 4001
      const reuseCloseCode = await new Promise<number>((resolve) => {
        const ws2 = new WebSocket(liveUrl);
        ws2.once('close', (code) => resolve(code));
      });
      expect(reuseCloseCode).toBe(4001);

      // Sandbox MUST NOT pause for idle while live view is active
      await clock.advanceBy(5000);
      expect(instance.paused).toBe(false);

      // Logout revokes live socket and kills bridge
      const closedPromise = new Promise<number>((resolve) => {
        liveWs.once('close', (code) => resolve(code));
      });
      await server.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: `Bearer ${sessionToken}` },
      });
      const logoutCloseCode = await closedPromise;
      expect(logoutCloseCode).toBe(4001);
      expect(instance.killed).toBe(true);

      clientWs.close();
    } finally {
      await server.app.close();
    }
  });

  it('delivers on-demand browser_screenshot fallback JPEG when streaming fails', async () => {
    const repository = new InMemoryBotsRepository();
    const clock = new FakeSandboxClock();
    const instance = new FakeStreamingSandboxInstance();
    instance.failStreaming = true;
    const handoffs = new Map<string, HandoffRegistryEntry>();
    const handoffLookup: HandoffLookup = {
      getByApprovalId: (id) => handoffs.get(id),
    };

    const server = await buildServer({
      env: makeTestEnv(),
      repository,
      sandboxDriver: createFakeDriver(instance),
      sandboxClock: clock,
      handoffLookup,
    });
    const baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });

    try {
      const loginRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/dev-login',
      });
      const { user, sessionToken } = loginRes.json() as {
        user: { id: string };
        sessionToken: string;
      };
      const bots = await repository.listBotsByUserId(user.id);
      const botId = bots[0]!.id;

      handoffs.set('approval-fb', {
        userId: user.id,
        threadId: botId,
        runId: 'run-fb',
        botId,
        approvalId: 'approval-fb',
        liveSessionId: 'live-fb',
        tabId: 'tab-1',
        expiresAt: new Date(clock.now() + 10 * 60 * 1000).toISOString(),
      });

      const wsTicketRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: { authorization: `Bearer ${sessionToken}` },
        payload: { purpose: 'client' },
      });
      const clientWs = await openClientWs(
        baseUrl,
        (wsTicketRes.json() as { ticket: string }).ticket,
      );

      const openRes = await sendRpc(clientWs, 'fb1', 'browserLive.open', {
        threadId: botId,
        approvalId: 'approval-fb',
        mode: 'view',
      });
      const liveTicket = openRes.data!.ticket as string;
      const liveUrl = `${baseUrl.replace(/^http/, 'ws')}${BROWSER_LIVE_WS_PATH}?ticket=${encodeURIComponent(liveTicket)}`;
      const liveWs = new WebSocket(liveUrl);

      const fallbackMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
        liveWs.once('message', (data) =>
          resolve(JSON.parse(data.toString('utf8'))),
        );
        liveWs.once('close', (code, reason) =>
          reject(new Error(`WS closed before fallback: ${code} ${reason.toString()}`)),
        );
        liveWs.once('error', reject);
      });

      expect(fallbackMsg).toMatchObject({
        type: 'fallback_screenshot',
        url: 'https://example.com/fallback',
        mimeType: 'image/jpeg',
        base64: TINY_JPEG.toString('base64'),
      });

      liveWs.close();
      clientWs.close();
    } finally {
      await server.app.close();
    }
  });

  it('rejects input frames from view-mode clients server-side, forwards ordered takeover input, and downgrades takeover to view', async () => {
    const repository = new InMemoryBotsRepository();
    const clock = new FakeSandboxClock();
    const instance = new FakeStreamingSandboxInstance();
    const handoffs = new Map<string, HandoffRegistryEntry>();
    const handoffLookup: HandoffLookup = {
      getByApprovalId: (id) => handoffs.get(id),
    };

    const server = await buildServer({
      env: makeTestEnv(),
      repository,
      sandboxDriver: createFakeDriver(instance),
      sandboxClock: clock,
      handoffLookup,
    });
    const baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
    const sockets: WebSocket[] = [];

    try {
      const loginRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/dev-login',
      });
      const { user, sessionToken } = loginRes.json() as {
        user: { id: string };
        sessionToken: string;
      };
      const bots = await repository.listBotsByUserId(user.id);
      const botId = bots[0]!.id;

      handoffs.set('approval-mode', {
        userId: user.id,
        threadId: botId,
        runId: 'run-mode',
        botId,
        approvalId: 'approval-mode',
        liveSessionId: 'live-1',
        tabId: 'tab-1',
        expiresAt: new Date(clock.now() + 10 * 60 * 1000).toISOString(),
      });

      const wsTicketRes = await server.app.inject({
        method: 'POST',
        url: '/api/auth/ws-ticket',
        headers: { authorization: `Bearer ${sessionToken}` },
        payload: { purpose: 'client' },
      });
      const clientWs = await openClientWs(
        baseUrl,
        (wsTicketRes.json() as { ticket: string }).ticket,
      );
      sockets.push(clientWs);
      let takeoverWs: WebSocket | undefined;

      // 1) Open in view mode — tampered client input MUST be rejected server-side
      const viewOpen = await sendRpc(clientWs, 'm1', 'browserLive.open', {
        threadId: botId,
        approvalId: 'approval-mode',
        mode: 'view',
      });
      if (!viewOpen.ok) throw new Error(`m1 failed: ${JSON.stringify(viewOpen.error)}`);
      const viewWs = new WebSocket(
        `${baseUrl.replace(/^http/, 'ws')}${BROWSER_LIVE_WS_PATH}?ticket=${encodeURIComponent(viewOpen.data!.ticket as string)}`,
      );
      sockets.push(viewWs);
      const viewMsgs: Array<Record<string, unknown>> = [];
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout waiting view ready')), 500);
        viewWs.on('message', (data, isBinary) => {
          if (isBinary) return;
          const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
          viewMsgs.push(parsed);
          if (parsed.type === 'ready') {
            clearTimeout(t);
            resolve();
          }
        });
        viewWs.once('error', reject);
      });

      const rejectedPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout view rejected')), 400);
        const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
          if (isBinary) return;
          const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
          if (parsed.type === 'input_rejected') {
            clearTimeout(t);
            viewWs.off('message', onMsg);
            resolve(parsed);
          }
        };
        viewWs.on('message', onMsg);
      });
      viewWs.send(JSON.stringify({ type: 'input_text', text: 'sneaky' }));
      const rejected = await rejectedPromise;
      expect(rejected).toMatchObject({
        type: 'input_rejected',
        code: 'VIEW_MODE_READ_ONLY',
      });
      expect(instance.sentInputs.some((s) => s.includes('sneaky'))).toBe(false);

      // Forged start command from client is also rejected
      const forgedRejectedPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout forged rejected')), 400);
        const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
          if (isBinary) return;
          const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
          if (parsed.type === 'input_rejected') {
            clearTimeout(t);
            viewWs.off('message', onMsg);
            resolve(parsed);
          }
        };
        viewWs.on('message', onMsg);
      });
      viewWs.send(
        JSON.stringify({
          type: 'start',
          liveSessionId: 'live-1',
          threadId: botId,
          tabId: 'tab-1',
          mode: 'takeover',
        }),
      );
      expect(await forgedRejectedPromise).toMatchObject({
        type: 'input_rejected',
        code: 'VALIDATION_ERROR',
      });
      viewWs.close();

      // 2) Open in takeover mode — ordered input forwarded, downgrade to view releases lock and blocks further input
      instance.sentInputs.length = 0;
      const takeoverOpen = await sendRpc(clientWs, 'm2', 'browserLive.open', {
        threadId: botId,
        approvalId: 'approval-mode',
        mode: 'takeover',
      });
      takeoverWs = new WebSocket(
        `${baseUrl.replace(/^http/, 'ws')}${BROWSER_LIVE_WS_PATH}?ticket=${encodeURIComponent(takeoverOpen.data!.ticket as string)}`,
      );
      sockets.push(takeoverWs);
      const takeoverWsRef = takeoverWs;
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout waiting takeover ready')), 500);
        takeoverWsRef.on('message', (data, isBinary) => {
          if (isBinary) return;
          const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
          if (parsed.type === 'ready') {
            clearTimeout(t);
            resolve();
          }
        });
        takeoverWsRef.once('error', reject);
      });

      const modeChangedPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout modeChanged')), 400);
        const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
          if (isBinary) return;
          const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
          if (parsed.type === 'mode') {
            clearTimeout(t);
            takeoverWs.off('message', onMsg);
            resolve(parsed);
          }
        };
        takeoverWs.on('message', onMsg);
      });

      takeoverWs.send(
        JSON.stringify({
          type: 'input_mouse',
          event: 'click',
          x: 42,
          y: 84,
          button: 'left',
          clickCount: 1,
        }),
      );
      takeoverWs.send(JSON.stringify({ type: 'input_text', text: 'user@example.com' }));
      takeoverWs.send(JSON.stringify({ type: 'set_mode', mode: 'view' }));
      expect(await modeChangedPromise).toEqual({ type: 'mode', mode: 'view' });

      const postDowngradeRejected = new Promise<Record<string, unknown>>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout postDowngradeRejected')), 400);
        const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
          if (isBinary) return;
          const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
          if (parsed.type === 'input_rejected') {
            clearTimeout(t);
            takeoverWs.off('message', onMsg);
            resolve(parsed);
          }
        };
        takeoverWs.on('message', onMsg);
      });
      takeoverWs.send(JSON.stringify({ type: 'input_text', text: 'after-downgrade' }));
      expect(await postDowngradeRejected).toMatchObject({
        type: 'input_rejected',
        code: 'VIEW_MODE_READ_ONLY',
      });

      const forwardedTypes = instance.sentInputs
        .map((line) => JSON.parse(line) as { type: string; text?: string; mode?: string })
        .filter((cmd) => cmd.type !== 'start' && cmd.type !== 'ack' && cmd.type !== 'stop');
      expect(forwardedTypes.map((c) => c.type)).toEqual([
        'input_mouse',
        'input_text',
        'set_mode',
      ]);
      expect(forwardedTypes[2]).toEqual({ type: 'set_mode', mode: 'view' });

      takeoverWs.close();
      clientWs.close();
    } finally {
      for (const s of sockets) s.terminate();
      await server.app.close();
    }
  });

  it.each(['allow_once', 'deny', 'timed_out', 'cancelled'] as const)(
    'closes active live socket and kills bridge via app.ts handoffRegistry.onSettled on %s',
    async (outcome) => {
      const repository = new InMemoryBotsRepository();
      const clock = new FakeSandboxClock();
      const instance = new FakeStreamingSandboxInstance();

      const server = await buildServer({
        env: makeTestEnv(),
        repository,
        sandboxDriver: createFakeDriver(instance),
        sandboxClock: clock,
      });
      const baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
      const sockets: WebSocket[] = [];

      try {
        const loginRes = await server.app.inject({
          method: 'POST',
          url: '/api/auth/dev-login',
        });
        const { user, sessionToken } = loginRes.json() as {
          user: { id: string };
          sessionToken: string;
        };
        const bots = await repository.listBotsByUserId(user.id);
        const botId = bots[0]!.id;

        const approvalId = `approval-settle-${outcome}`;
        const liveSessionId = `live-settle-${outcome}`;
        server.handoffRegistry.register({
          userId: user.id,
          threadId: botId,
          runId: `run-${outcome}`,
          botId,
          approvalId,
          liveSessionId,
          tabId: 'tab-1',
          expiresAt: new Date(clock.now() + 10 * 60 * 1000).toISOString(),
        });

        const wsTicketRes = await server.app.inject({
          method: 'POST',
          url: '/api/auth/ws-ticket',
          headers: { authorization: `Bearer ${sessionToken}` },
          payload: { purpose: 'client' },
        });
        const clientWs = await openClientWs(
          baseUrl,
          (wsTicketRes.json() as { ticket: string }).ticket,
        );
        sockets.push(clientWs);

        const openRes = await sendRpc(clientWs, `open-${outcome}`, 'browserLive.open', {
          threadId: botId,
          approvalId,
          mode: 'takeover',
        });
        expect(openRes.ok).toBe(true);
        const liveWs = new WebSocket(
          `${baseUrl.replace(/^http/, 'ws')}${BROWSER_LIVE_WS_PATH}?ticket=${encodeURIComponent(openRes.data!.ticket as string)}`,
        );
        sockets.push(liveWs);

        await new Promise<void>((resolve, reject) => {
          liveWs.on('message', (data, isBinary) => {
            if (isBinary) return;
            const parsed = JSON.parse(data.toString('utf8')) as { type: string };
            if (parsed.type === 'ready') resolve();
          });
          liveWs.once('error', reject);
        });

        const closedPromise = new Promise<number>((resolve) => {
          liveWs.once('close', (code) => resolve(code));
        });

        if (outcome === 'cancelled') {
          server.handoffRegistry.settleByRun(user.id, botId, `run-${outcome}`, 'cancelled');
        } else {
          server.handoffRegistry.settle(approvalId, outcome);
        }

        const closeCode = await closedPromise;
        expect(closeCode).toBe(4000);
        expect(instance.killed).toBe(true);
        expect(server.browserLiveSessionManager.getActiveSessionCount()).toBe(0);
      } finally {
        for (const s of sockets) s.terminate();
        await server.app.close();
      }
    },
  );
});

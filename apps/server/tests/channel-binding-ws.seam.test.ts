import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { EventEmitter } from 'node:events';
import type {
  ChannelBindingDto,
  ChannelPairingCodeDto,
  ExternalChannelDto,
  WsEventFrame,
  WsResFrame,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { attachMachineSocket } from '../src/ws/machine-gateway.js';
import { waitFor } from './support/async.js';
import { startChatRig, type ChatRig } from './support/chat-rig.js';
import { FakeTelegramServer } from './support/fake-telegram.js';
import {
  createAsyncGate,
  sendRawMachineHello,
  waitForClose,
} from './support/machine-bridge-helpers.js';

interface WsErrorResult {
  readonly code: string;
  readonly message: string;
}

class WsTestClient {
  readonly events: WsEventFrame[] = [];
  private seq = 0;
  private readonly pending = new Map<string, (frame: WsResFrame) => void>();

  private constructor(
    private readonly ws: WebSocket,
    readonly cookie: string,
    readonly baseUrl: string,
    readonly machineWsUrl: string,
  ) {
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as
        | WsResFrame
        | WsEventFrame;
      if (frame.type === 'event') {
        this.events.push(frame);
        return;
      }
      const resolver = this.pending.get(frame.id);
      if (resolver) {
        this.pending.delete(frame.id);
        resolver(frame);
      }
    });
  }

  static async open(rig: ChatRig): Promise<WsTestClient> {
    const addr = rig.server.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(rig.credentials),
    });
    const cookie = loginRes.headers.get('set-cookie') ?? '';
    const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { cookie },
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?ticket=${ticket}`);
    const client = new WsTestClient(
      ws,
      cookie,
      baseUrl,
      `ws://127.0.0.1:${addr.port}/ws/machine`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await waitFor(() =>
      client.events.some((e) => e.event === 'connection.ready'),
    );
    return client;
  }

  callRaw(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<WsResFrame> {
    const id = `req-${++this.seq}`;
    return new Promise<WsResFrame>((resolve) => {
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  }

  async request<T>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    const frame = await this.callRaw(method, params);
    if (!frame.ok) {
      throw new Error(
        `WS ${method} failed (${frame.error?.code}): ${frame.error?.message}`,
      );
    }
    return frame.data as T;
  }

  async requestError(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<WsErrorResult> {
    const frame = await this.callRaw(method, params);
    if (frame.ok || !frame.error) {
      throw new Error(`Expected WS ${method} to fail, but it succeeded`);
    }
    return { code: frame.error.code, message: frame.error.message };
  }

  async issueMachineTicket(): Promise<string> {
    const res = await fetch(`${this.baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: this.cookie,
      },
      body: JSON.stringify({ purpose: 'machine' }),
    });
    const { ticket } = (await res.json()) as { ticket: string };
    return ticket;
  }

  channelsUpdatedEvents(): Array<{ channels: ExternalChannelDto[] }> {
    return this.events
      .filter((e) => e.event === 'channels.updated')
      .map((e) => e.payload as { channels: ExternalChannelDto[] });
  }

  close(): void {
    this.ws.close();
  }
}

class FakeOpenSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  readonly OPEN = WebSocket.OPEN;
  readonly CLOSED = WebSocket.CLOSED;
  readonly sent: string[] = [];

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit('close', 4001, Buffer.from('closed'));
  }

  terminate(): void {
    this.close();
  }
}

describe('Channel Binding WS controls & Desktop Host removal cascade', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupRigWithPairedBinding(options?: {
    inboundOnly?: boolean;
    notifyProactive?: boolean;
  }) {
    const telegram = new FakeTelegramServer();
    const rig = await startChatRig({
      channelFetchFn: telegram.fetchFn,
      disableChannelStartup: true,
    });
    const ws = await WsTestClient.open(rig);
    const openSockets: WebSocket[] = [];
    cleanups.push(async () => {
      for (const s of openSockets) {
        if (
          s.readyState === WebSocket.OPEN ||
          s.readyState === WebSocket.CONNECTING
        ) {
          s.close();
        }
      }
      ws.close();
      await rig.close();
    });

    const { channel } = await ws.request<{ channel: ExternalChannelDto }>(
      'channels.create',
      {
        provider: 'telegram',
        name: 'Binding Control Bot',
        botToken: telegram.validToken,
        enabled: true,
      },
    );

    const { pairing } = await ws.request<{ pairing: ChannelPairingCodeDto }>(
      'channels.pairing.create',
      {
        channelId: channel.id,
        targetType: 'bot',
        targetId: rig.botId,
        ...(options?.notifyProactive !== undefined
          ? { notifyProactive: options.notifyProactive }
          : {}),
        ...(options?.inboundOnly !== undefined
          ? { inboundOnly: options.inboundOnly }
          : {}),
      },
    );

    const binding =
      await rig.repository.channels.consumePairingCodeAndUpsertBinding({
        channelId: channel.id,
        code: pairing.code,
        externalChatId: 'chat-ws-1',
        externalChatType: 'dm',
        senderId: '9001',
      });

    return { rig, ws, channel, pairing, binding, openSockets };
  }

  it('forwards inboundOnly in channels.pairing.create and validates/updates binding patches via channels.bindings.update', async () => {
    const { rig, ws, pairing, binding } = await setupRigWithPairedBinding({
      inboundOnly: true,
      notifyProactive: true,
    });

    expect(pairing.inboundOnly).toBe(true);
    expect(binding.inboundOnly).toBe(true);
    expect(binding.notifyProactive).toBe(true);
    expect(binding.preferredMachineId).toBeNull();

    // Empty patch is rejected with VALIDATION_ERROR
    const emptyErr = await ws.requestError('channels.bindings.update', {
      bindingId: binding.id,
    });
    expect(emptyErr.code).toBe('VALIDATION_ERROR');

    // Unknown machineId returns NOT_FOUND
    const unknownErr = await ws.requestError('channels.bindings.update', {
      bindingId: binding.id,
      preferredMachineId: 'unknown-machine',
    });
    expect(unknownErr).toEqual({
      code: 'NOT_FOUND',
      message: 'Desktop host not found',
    });

    // Cross-user machineId returns NOT_FOUND
    const otherUser = await rig.repository.createUserWithDefaultBot({
      email: `other-${randomUUID()}@example.com`,
      passwordHash: 'hash',
      displayName: 'Other',
    });
    await rig.repository.upsertDesktopHost({
      userId: otherUser.user.id,
      machineId: 'other-user-mac',
      label: 'Other Mac',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '1.0.0',
    });
    const crossUserErr = await ws.requestError('channels.bindings.update', {
      bindingId: binding.id,
      preferredMachineId: 'other-user-mac',
    });
    expect(crossUserErr).toEqual({
      code: 'NOT_FOUND',
      message: 'Desktop host not found',
    });

    // Owned machineId succeeds and broadcasts channels.updated
    await rig.repository.upsertDesktopHost({
      userId: rig.userId,
      machineId: 'alice-mac-1',
      label: 'Alice Mac',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '1.0.0',
    });
    const eventsBeforePin = ws.channelsUpdatedEvents().length;
    const pinned = await ws.request<{ binding: ChannelBindingDto }>(
      'channels.bindings.update',
      {
        bindingId: binding.id,
        preferredMachineId: 'alice-mac-1',
      },
    );
    expect(pinned.binding).toMatchObject({
      id: binding.id,
      inboundOnly: true,
      notifyProactive: true,
      preferredMachineId: 'alice-mac-1',
    });
    await waitFor(
      () => ws.channelsUpdatedEvents().length > eventsBeforePin,
    );

    // Toggling inboundOnly preserves notifyProactive and preferredMachineId
    const toggled = await ws.request<{ binding: ChannelBindingDto }>(
      'channels.bindings.update',
      {
        bindingId: binding.id,
        inboundOnly: false,
      },
    );
    expect(toggled.binding).toMatchObject({
      inboundOnly: false,
      notifyProactive: true,
      preferredMachineId: 'alice-mac-1',
    });

    // Passing null clears preferredMachineId while preserving flags
    const cleared = await ws.request<{ binding: ChannelBindingDto }>(
      'channels.bindings.update',
      {
        bindingId: binding.id,
        preferredMachineId: null,
      },
    );
    expect(cleared.binding).toMatchObject({
      inboundOnly: false,
      notifyProactive: true,
      preferredMachineId: null,
    });
  });

  it('clears preferredMachineId and broadcasts channels.updated on offline machines.remove (and skips broadcast when unaffected)', async () => {
    const { rig, ws, binding } = await setupRigWithPairedBinding();
    await rig.repository.upsertDesktopHost({
      userId: rig.userId,
      machineId: 'offline-pinned',
      label: 'Offline Pinned',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '1.0.0',
    });
    await rig.repository.upsertDesktopHost({
      userId: rig.userId,
      machineId: 'offline-unused',
      label: 'Offline Unused',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '1.0.0',
    });

    await ws.request('channels.bindings.update', {
      bindingId: binding.id,
      preferredMachineId: 'offline-pinned',
    });
    const eventsAfterPin = ws.channelsUpdatedEvents().length;

    // Removing an unused offline machine does not emit channels.updated
    await ws.request('machines.remove', { machineId: 'offline-unused' });
    expect(ws.channelsUpdatedEvents().length).toBe(eventsAfterPin);
    expect(
      (await rig.repository.channels.findBindingByIdForUser(binding.id, rig.userId))
        ?.preferredMachineId,
    ).toBe('offline-pinned');

    // Removing the pinned offline machine clears preferredMachineId and broadcasts channels.updated
    await ws.request('machines.remove', { machineId: 'offline-pinned' });
    await waitFor(
      () => ws.channelsUpdatedEvents().length > eventsAfterPin,
    );
    const latest = ws.channelsUpdatedEvents().at(-1)!;
    const broadcastBinding = latest.channels
      .flatMap((c) => c.bindings)
      .find((b) => b.id === binding.id);
    expect(broadcastBinding?.preferredMachineId).toBeNull();
    expect(
      (await rig.repository.channels.findBindingByIdForUser(binding.id, rig.userId))
        ?.preferredMachineId,
    ).toBeNull();
  });

  it('clears preferredMachineId and broadcasts channels.updated on online machines.remove (revokeMachine path)', async () => {
    const { rig, ws, binding, openSockets } = await setupRigWithPairedBinding();
    const machineId = `online-mac-${randomUUID().slice(0, 8)}`;

    const { ws: machineWs, receivedAck } = await sendRawMachineHello(
      ws.machineWsUrl,
      await ws.issueMachineTicket(),
      machineId,
      openSockets,
      'Online Mac',
    );
    await waitFor(() => receivedAck());
    expect(rig.server.machineRegistry.isOnline(rig.userId, machineId)).toBe(true);

    await ws.request('channels.bindings.update', {
      bindingId: binding.id,
      preferredMachineId: machineId,
    });
    const eventsBeforeRemove = ws.channelsUpdatedEvents().length;

    const closeCodePromise = waitForClose(machineWs);
    await ws.request('machines.remove', { machineId });
    expect(await closeCodePromise).toBe(4001);

    await waitFor(
      () => ws.channelsUpdatedEvents().length > eventsBeforeRemove,
    );
    const latest = ws.channelsUpdatedEvents().at(-1)!;
    const broadcastBinding = latest.channels
      .flatMap((c) => c.bindings)
      .find((b) => b.id === binding.id);
    expect(broadcastBinding?.preferredMachineId).toBeNull();
    expect(await rig.repository.findDesktopHost(rig.userId, machineId)).toBeNull();
  });

  it('runs fallback deleteDesktopHost and broadcasts channels.updated when activeConn disconnects before revokeMachine', async () => {
    const { rig, ws, binding } = await setupRigWithPairedBinding();
    const machineId = `race-disconnect-${randomUUID().slice(0, 8)}`;

    await rig.repository.upsertDesktopHost({
      userId: rig.userId,
      machineId,
      label: 'Racing Mac',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '1.0.0',
    });

    const fakeSocket = new FakeOpenSocket() as unknown as WebSocket;
    rig.server.machineRegistry.register({
      userId: rig.userId,
      machineId,
      sessionId: 'sess-race',
      connectionId: 'conn-race',
      socket: fakeSocket,
    });

    await ws.request('channels.bindings.update', {
      bindingId: binding.id,
      preferredMachineId: machineId,
    });
    const eventsBeforeRemove = ws.channelsUpdatedEvents().length;

    // Simulate the socket disconnecting between getConnection() and revokeMachine()
    const origRevoke = rig.server.machineRegistry.revokeMachine.bind(
      rig.server.machineRegistry,
    );
    rig.server.machineRegistry.revokeMachine = async (u, m, opts) => {
      rig.server.machineRegistry.revokeMachine = origRevoke;
      // Unregister so revokeMachine returns null without invoking beforeRelease
      const current = rig.server.machineRegistry.getConnection(u, m);
      if (current) {
        rig.server.machineRegistry.unregisterIfMatch(
          u,
          m,
          current.socket,
          current.generation,
        );
      }
      return origRevoke(u, m, opts);
    };

    await ws.request('machines.remove', { machineId });

    await waitFor(
      () => ws.channelsUpdatedEvents().length > eventsBeforeRemove,
    );
    expect(await rig.repository.findDesktopHost(rig.userId, machineId)).toBeNull();
    const latest = ws.channelsUpdatedEvents().at(-1)!;
    const broadcastBinding = latest.channels
      .flatMap((c) => c.bindings)
      .find((b) => b.id === binding.id);
    expect(broadcastBinding?.preferredMachineId).toBeNull();
  });

  it('clears preferredMachineId and broadcasts channels.updated on machine-gateway aborted-hello cleanup', async () => {
    const { rig, ws, binding } = await setupRigWithPairedBinding();
    const machineId = `aborted-hello-${randomUUID().slice(0, 8)}`;

    // Pause upsertDesktopHost so we can bump revokeEpoch + pin a binding while hello is in flight
    const upsertGate = createAsyncGate();
    const origUpsert = rig.repository.upsertDesktopHost.bind(rig.repository);
    rig.repository.upsertDesktopHost = async (input) => {
      if (input.machineId !== machineId) return origUpsert(input);
      rig.repository.upsertDesktopHost = origUpsert;
      const saved = await origUpsert(input);
      upsertGate.markEntered();
      await upsertGate.wait();
      return saved;
    };

    const fakeSocket = new FakeOpenSocket();
    attachMachineSocket(
      fakeSocket as unknown as WebSocket,
      {
        connectionId: 'conn-aborted-hello',
        userId: rig.userId,
        sessionId: 'sess-aborted-hello',
        socket: fakeSocket as unknown as WebSocket,
        channel: 'machine',
      },
      {
        repository: rig.repository,
        registry: rig.server.registry,
        machineRegistry: rig.server.machineRegistry,
        machineCallCoordinator: rig.server.machineCallCoordinator,
        approvalCoordinator: rig.server.approvalCoordinator,
        executionTargetRouter: rig.server.executionTargetRouter,
      },
      [
        Buffer.from(
          JSON.stringify({
            type: 'machine.hello',
            machineId,
            label: 'Aborted Hello Mac',
            platform: 'darwin',
            arch: 'arm64',
            appVersion: '1.0.0',
            defaultCwd: '~',
            capabilities: [],
          }),
        ),
      ],
    );

    await upsertGate.entered;

    // Pin binding to the freshly upserted host and bump revokeEpoch to abort the hello
    await ws.request('channels.bindings.update', {
      bindingId: binding.id,
      preferredMachineId: machineId,
    });
    const eventsBeforeCleanup = ws.channelsUpdatedEvents().length;
    rig.server.machineRegistry.bumpRevokeEpoch(rig.userId, machineId);

    upsertGate.release();

    await waitFor(
      () => ws.channelsUpdatedEvents().length > eventsBeforeCleanup,
    );
    expect(await rig.repository.findDesktopHost(rig.userId, machineId)).toBeNull();
    const latest = ws.channelsUpdatedEvents().at(-1)!;
    const broadcastBinding = latest.channels
      .flatMap((c) => c.bindings)
      .find((b) => b.id === binding.id);
    expect(broadcastBinding?.preferredMachineId).toBeNull();
  });
});

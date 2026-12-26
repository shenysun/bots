import { describe, expect, it } from 'vitest';
import type {
  ChannelBindingDto,
  ChannelPairingCodeDto,
  ExternalChannelDto,
  WsReqFrame,
} from '@bots/protocol';
import {
  createBotsClient,
  reduceChannelBindingDeleted,
  reduceChannelBindingUpserted,
  reduceChannelDeleted,
  reduceChannelsUpdated,
  reduceChannelUpserted,
  WS_READY_STATE,
  type ClientState,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';
import {
  INITIAL_CLIENT_STATE,
  createUnauthenticatedStatePatch,
} from '../src/bots-client-state.js';

const NOW = '2026-12-23T10:00:00.000Z';

function makeBinding(
  overrides: Partial<ChannelBindingDto> = {},
): ChannelBindingDto {
  return {
    id: 'bind-1',
    channelId: 'ch-1',
    userId: 'user-1',
    externalChatId: '10001',
    externalChatType: 'dm',
    externalChatTitle: 'Alice DM',
    ownerExternalUserId: '10001',
    targetType: 'bot',
    targetId: 'bot-1',
    notifyProactive: false,
    inboundOnly: false,
    preferredMachineId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeChannel(
  overrides: Partial<ExternalChannelDto> = {},
): ExternalChannelDto {
  return {
    id: 'ch-1',
    userId: 'user-1',
    provider: 'telegram',
    name: 'Personal Telegram',
    credentialHint: '@my_bots_bot',
    enabled: true,
    status: 'connected',
    lastError: null,
    bindings: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

class FakeChannelSocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  readonly sentFrames: WsReqFrame[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(
    private readonly onRequest: (
      socket: FakeChannelSocket,
      frame: WsReqFrame,
    ) => void,
  ) {}

  send(data: string): void {
    const frame = JSON.parse(data) as WsReqFrame;
    this.sentFrames.push(frame);
    this.onRequest(this, frame);
  }

  close(code = 1000, reason = ''): void {
    this.readyState = WS_READY_STATE.CLOSED;
    this.onclose?.({ code, reason });
  }

  open(): void {
    this.readyState = WS_READY_STATE.OPEN;
    this.onopen?.({});
  }

  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('@bots/client-core channels store reducers', () => {
  it('applies immutable transitions for channels and bindings', () => {
    const b1 = makeBinding({ id: 'bind-1', notifyProactive: false });
    const ch1 = makeChannel({ id: 'ch-1', bindings: [b1] });
    const ch2 = makeChannel({ id: 'ch-2', name: 'Work Telegram' });

    const initial: ClientState = {
      ...INITIAL_CLIENT_STATE,
      channels: [ch1],
    };

    const listPatch = reduceChannelsUpdated([ch1, ch2]);
    expect(listPatch.channels).toEqual([ch1, ch2]);
    expect(listPatch.channels).not.toBe(initial.channels);

    const stateBoth: ClientState = { ...initial, ...listPatch };
    const disabledCh1 = { ...ch1, enabled: false };
    const upsertPatch = reduceChannelUpserted(stateBoth, disabledCh1);
    expect(upsertPatch.channels).toEqual([disabledCh1, ch2]);
    expect(upsertPatch.channels).not.toBe(stateBoth.channels);
    expect(stateBoth.channels[0]?.enabled).toBe(true);

    const updatedBinding = { ...b1, notifyProactive: true };
    const bindingPatch = reduceChannelBindingUpserted(
      stateBoth,
      updatedBinding,
    );
    expect(bindingPatch.channels?.[0]?.bindings).toEqual([updatedBinding]);
    expect(bindingPatch.channels?.[0]).not.toBe(ch1);
    expect(bindingPatch.channels?.[0]?.bindings).not.toBe(ch1.bindings);
    expect(ch1.bindings[0]?.notifyProactive).toBe(false);

    const deleteBindingPatch = reduceChannelBindingDeleted(
      { ...stateBoth, ...bindingPatch },
      'bind-1',
    );
    expect(deleteBindingPatch.channels?.[0]?.bindings).toEqual([]);
    expect(deleteBindingPatch.channels?.[1]).toBe(ch2);

    const deleteChannelPatch = reduceChannelDeleted(stateBoth, 'ch-1');
    expect(deleteChannelPatch.channels).toEqual([ch2]);
    expect(deleteChannelPatch.channels).not.toBe(stateBoth.channels);

    const unauthPatch = createUnauthenticatedStatePatch();
    expect(unauthPatch.channels).toEqual([]);
  });
});

describe('@bots/client-core BotsClient channels seam', () => {
  it('hydrates channels on auth, supports all 8 RPC methods, handles channels.updated live, and clears on reset', async () => {
    const b1 = makeBinding({ id: 'bind-1', channelId: 'ch-1' });
    let serverChannels: ExternalChannelDto[] = [
      makeChannel({ id: 'ch-1', bindings: [b1] }),
    ];
    const sockets: FakeChannelSocket[] = [];
    let uuidSeq = 0;

    const bridge: PlatformBridge = {
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/healthz')) {
          return createJsonResponse({
            status: 'ok',
            service: 'bots-server',
            time: NOW,
            devLoginEnabled: true,
          });
        }
        if (url.endsWith('/api/auth/me')) {
          return createJsonResponse({
            user: {
              id: 'user-1',
              email: 'dev@example.com',
              displayName: 'Dev',
              createdAt: NOW,
            },
          });
        }
        if (url.endsWith('/api/auth/ws-ticket')) {
          return createJsonResponse({
            ticket: 'ws-ticket-1',
            expiresAt: '2026-12-23T11:00:00.000Z',
          });
        }
        return createJsonResponse({ ok: true });
      },
      createWebSocket: () => {
        const socket = new FakeChannelSocket((sock, frame) => {
          switch (frame.method) {
            case 'bots.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { bots: [] } });
              return;
            case 'groups.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { groups: [] } });
              return;
            case 'machines.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { machines: [] } });
              return;
            case 'connectors.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { connectors: [] } });
              return;
            case 'routines.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { routines: [] } });
              return;
            case 'memories.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { memories: [] } });
              return;
            case 'artifacts.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { artifacts: [] } });
              return;
            case 'skills.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { skills: [] } });
              return;
            case 'channels.list':
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { channels: serverChannels },
              });
              return;
            case 'channels.create': {
              const p = frame.params as {
                provider: 'telegram';
                name: string;
                botToken: string;
              };
              const created = makeChannel({
                id: 'ch-2',
                provider: p.provider,
                name: p.name,
                credentialHint: '@new_bot',
                bindings: [],
              });
              serverChannels = [...serverChannels, created];
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { channel: created },
              });
              return;
            }
            case 'channels.update': {
              const p = frame.params as { channelId: string; enabled?: boolean };
              serverChannels = serverChannels.map((c) =>
                c.id === p.channelId && p.enabled !== undefined
                  ? { ...c, enabled: p.enabled }
                  : c,
              );
              const updated = serverChannels.find((c) => c.id === p.channelId)!;
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { channel: updated },
              });
              return;
            }
            case 'channels.delete': {
              const p = frame.params as { channelId: string };
              serverChannels = serverChannels.filter((c) => c.id !== p.channelId);
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { deleted: true, channelId: p.channelId },
              });
              return;
            }
            case 'channels.test':
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { ok: true, botUsername: 'new_bot', botDisplayName: 'New Bot' },
              });
              return;
            case 'channels.pairing.create': {
              const p = frame.params as {
                channelId: string;
                targetType: 'bot' | 'group';
                targetId: string;
                notifyProactive?: boolean;
                inboundOnly?: boolean;
              };
              const pairing: ChannelPairingCodeDto = {
                code: 'ABCD1234',
                channelId: p.channelId,
                targetType: p.targetType,
                targetId: p.targetId,
                notifyProactive: p.notifyProactive ?? false,
                inboundOnly: p.inboundOnly ?? false,
                expiresAt: '2026-12-23T10:10:00.000Z',
              };
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { pairing },
              });
              return;
            }
            case 'channels.bindings.update': {
              const p = frame.params as {
                bindingId: string;
                notifyProactive?: boolean;
                inboundOnly?: boolean;
                preferredMachineId?: string | null;
              };
              let updatedBinding: ChannelBindingDto | null = null;
              serverChannels = serverChannels.map((c) => ({
                ...c,
                bindings: c.bindings.map((b) => {
                  if (b.id !== p.bindingId) return b;
                  updatedBinding = {
                    ...b,
                    ...(p.notifyProactive !== undefined
                      ? { notifyProactive: p.notifyProactive }
                      : {}),
                    ...(p.inboundOnly !== undefined
                      ? { inboundOnly: p.inboundOnly }
                      : {}),
                    ...(p.preferredMachineId !== undefined
                      ? { preferredMachineId: p.preferredMachineId }
                      : {}),
                  };
                  return updatedBinding;
                }),
              }));
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { binding: updatedBinding! },
              });
              return;
            }
            case 'channels.bindings.delete': {
              const p = frame.params as { bindingId: string };
              serverChannels = serverChannels.map((c) => ({
                ...c,
                bindings: c.bindings.filter((b) => b.id !== p.bindingId),
              }));
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { deleted: true, bindingId: p.bindingId },
              });
              return;
            }
            default:
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: false,
                error: { code: 'BAD_REQUEST', message: `Unhandled: ${frame.method}` },
              });
          }
        });
        sockets.push(socket);
        queueMicrotask(() => socket.open());
        return socket;
      },
      storage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      randomUUID: () => `uuid-${++uuidSeq}`,
    };

    const client = createBotsClient({
      baseUrl: 'http://127.0.0.1:3000',
      wsUrl: 'ws://127.0.0.1:3000/ws',
      bridge,
      heartbeatIntervalMs: 0,
    });

    await client.initialize();
    await Promise.resolve();
    await Promise.resolve();

    expect(client.getState().channels.map((c) => c.id)).toEqual(['ch-1']);

    // Create
    const prevRef = client.getState().channels;
    const created = await client.createChannel({
      provider: 'telegram',
      name: 'Ops Bot',
      botToken: '123456:token',
    });
    expect(created.id).toBe('ch-2');
    expect(client.getState().channels).not.toBe(prevRef);
    expect(client.getState().channels.map((c) => c.id)).toEqual(['ch-1', 'ch-2']);

    // Test
    const testRes = await client.testChannel({
      provider: 'telegram',
      botToken: '123456:token',
    });
    expect(testRes).toEqual({
      ok: true,
      botUsername: 'new_bot',
      botDisplayName: 'New Bot',
    });

    // Update
    const updated = await client.updateChannel({
      channelId: 'ch-1',
      enabled: false,
    });
    expect(updated.enabled).toBe(false);
    expect(client.getState().channels.find((c) => c.id === 'ch-1')?.enabled).toBe(false);

    // Pairing code
    const pairing = await client.createChannelPairingCode({
      channelId: 'ch-1',
      targetType: 'bot',
      targetId: 'bot-1',
    });
    expect(pairing.code).toBe('ABCD1234');
    const roPairing = await client.createChannelPairingCode({
      channelId: 'ch-1',
      targetType: 'bot',
      targetId: 'bot-1',
      inboundOnly: true,
    });
    expect(roPairing.inboundOnly).toBe(true);

    // Update binding
    const updatedBinding = await client.updateChannelBinding({
      bindingId: 'bind-1',
      notifyProactive: true,
    });
    expect(updatedBinding.notifyProactive).toBe(true);
    expect(
      client.getState().channels.find((c) => c.id === 'ch-1')?.bindings[0]
        ?.notifyProactive,
    ).toBe(true);

    // Partial patches: inboundOnly and preferredMachineId set/clear
    const bindingOf = () =>
      client.getState().channels.find((c) => c.id === 'ch-1')?.bindings[0];
    await client.updateChannelBinding({ bindingId: 'bind-1', inboundOnly: true });
    expect(bindingOf()).toMatchObject({ inboundOnly: true, notifyProactive: true });
    await client.updateChannelBinding({
      bindingId: 'bind-1',
      preferredMachineId: 'mac-1',
    });
    expect(bindingOf()).toMatchObject({ inboundOnly: true, preferredMachineId: 'mac-1' });
    await client.updateChannelBinding({ bindingId: 'bind-1', preferredMachineId: null });
    expect(bindingOf()?.preferredMachineId).toBeNull();
    expect(bindingOf()?.inboundOnly).toBe(true);

    // Delete binding
    await client.deleteChannelBinding('bind-1');
    expect(
      client.getState().channels.find((c) => c.id === 'ch-1')?.bindings,
    ).toEqual([]);

    // Live channels.updated push replaces list immutably
    const ch3 = makeChannel({ id: 'ch-3', name: 'Pushed Channel' });
    const beforePush = client.getState().channels;
    sockets[0]!.deliver({
      type: 'event',
      event: 'channels.updated',
      payload: { channels: [ch3] },
    });
    expect(client.getState().channels).not.toBe(beforePush);
    expect(client.getState().channels.map((c) => c.id)).toEqual(['ch-3']);

    // Delete channel
    await client.deleteChannel('ch-3');
    expect(client.getState().channels).toEqual([]);

    // Reset clears channels
    sockets[0]!.deliver({
      type: 'event',
      event: 'channels.updated',
      payload: { channels: [ch3] },
    });
    expect(client.getState().channels.length).toBe(1);
    client.resetSessionState('signed out');
    expect(client.getState().channels).toEqual([]);

    client.dispose();
  });
});

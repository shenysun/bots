import { describe, expect, it, vi } from 'vitest';
import type { PlatformBridge } from '../src/platform-bridge.js';
import { ClientApiError } from '../src/auth-client.js';
import {
  INITIAL_CLIENT_STATE,
  createUnauthenticatedStatePatch,
} from '../src/bots-client-state.js';
import { transcribeAudioViaBridge } from '../src/bots-client-voice.js';
import { bindBotsClientWsEvents } from '../src/bots-client-ws.js';
import type { WsClient } from '../src/ws-client.js';

function makeBridge(options: {
  token?: string | null;
  fetchImpl: typeof fetch;
}): PlatformBridge {
  return {
    fetch: options.fetchImpl,
    createWebSocket: () => {
      throw new Error('not used');
    },
    storage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    randomUUID: () => 'uuid-1',
    ...(options.token !== undefined
      ? {
          sessionToken: {
            get: async () => options.token ?? null,
            set: async () => undefined,
            clear: async () => undefined,
          },
        }
      : {}),
  };
}

describe('transcribeAudioViaBridge', () => {
  it('uploads audio via multipart field "file" using cookie auth by default', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({ text: '你好世界', language: 'zh', durationMs: 1200 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const bridge = makeBridge({ fetchImpl: fetchMock });
    const audio = new Blob(['fake-audio'], { type: 'audio/webm' });

    const result = await transcribeAudioViaBridge(
      'https://api.example.com',
      bridge,
      audio,
    );

    expect(result).toEqual({
      text: '你好世界',
      language: 'zh',
      durationMs: 1200,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example.com/api/voice/transcribe');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('include');
    expect(init?.headers).toEqual({});
    expect(init?.body).toBeInstanceOf(FormData);
    const file = (init?.body as FormData).get('file');
    expect(file).toBeInstanceOf(Blob);
    expect((file as File).name).toBe('recording.webm');
  });

  it('uses Bearer auth with credentials omitted and forwards AbortSignal', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ text: 'hello' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const bridge = makeBridge({ token: 'tok-abc', fetchImpl: fetchMock });
    const audio = new Blob(['wav-bytes'], { type: 'audio/wav' });

    await transcribeAudioViaBridge('https://api.example.com', bridge, audio, {
      filename: 'clip.wav',
      signal: controller.signal,
    });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.credentials).toBe('omit');
    expect(init?.headers).toEqual({ authorization: 'Bearer tok-abc' });
    expect(init?.signal).toBe(controller.signal);
    const file = (init?.body as FormData).get('file') as File;
    expect(file.name).toBe('clip.wav');
  });

  it('throws ClientApiError for structured error JSON responses', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          error: { code: 'RATE_LIMITED', message: '请求过于频繁' },
        }),
        { status: 429, headers: { 'content-type': 'application/json' } },
      ),
    );
    const bridge = makeBridge({ fetchImpl: fetchMock });
    const audio = new Blob(['audio'], { type: 'audio/webm' });

    await expect(
      transcribeAudioViaBridge('https://api.example.com', bridge, audio),
    ).rejects.toMatchObject({
      name: 'ClientApiError',
      code: 'RATE_LIMITED',
      message: '请求过于频繁',
      status: 429,
    });
  });

  it('maps non-JSON 413 and 503 responses to typed ClientApiError codes', async () => {
    const fetch413 = vi.fn<typeof fetch>(
      async () => new Response('too large', { status: 413 }),
    );
    await expect(
      transcribeAudioViaBridge(
        'https://api.example.com',
        makeBridge({ fetchImpl: fetch413 }),
        new Blob(['x'], { type: 'audio/webm' }),
      ),
    ).rejects.toEqual(
      new ClientApiError('PAYLOAD_TOO_LARGE', 'HTTP 413 error', 413),
    );

    const fetch503 = vi.fn<typeof fetch>(
      async () => new Response('unavailable', { status: 503 }),
    );
    await expect(
      transcribeAudioViaBridge(
        'https://api.example.com',
        makeBridge({ fetchImpl: fetch503 }),
        new Blob(['x'], { type: 'audio/webm' }),
      ),
    ).rejects.toEqual(
      new ClientApiError('SERVICE_UNAVAILABLE', 'HTTP 503 error', 503),
    );
  });
});

describe('ClientState voiceSttEnabled hydration and reset', () => {
  it('defaults to false and resets in unauthenticated state patch', () => {
    expect(INITIAL_CLIENT_STATE.voiceSttEnabled).toBe(false);
    expect(createUnauthenticatedStatePatch().voiceSttEnabled).toBe(false);
  });

  it('hydrates voiceSttEnabled from connection.ready event', () => {
    const handlers = new Map<string, (payload: unknown, frame: { seq: number }) => void>();
    const ws = {
      onStatusChange: () => () => undefined,
      onEvent: (event: string, handler: (payload: unknown, frame: { seq: number }) => void) => {
        handlers.set(event, handler);
        return () => undefined;
      },
    } as unknown as WsClient;

    let state = { ...INITIAL_CLIENT_STATE };
    bindBotsClientWsEvents({
      ws,
      sync: { follow: () => undefined } as never,
      getState: () => state,
      updateState: (patch) => {
        state = { ...state, ...patch };
      },
      setMachinesLoaded: () => undefined,
      onWsStatus: () => undefined,
      onBotDeleted: () => undefined,
      onGroupDeleted: () => undefined,
      onSessionRevoked: () => undefined,
    });

    const onReady = handlers.get('connection.ready')!;
    onReady({ userId: 'u1', voiceSttEnabled: true }, { seq: 1 });
    expect(state.voiceSttEnabled).toBe(true);

    onReady({ userId: 'u1', voiceSttEnabled: false }, { seq: 2 });
    expect(state.voiceSttEnabled).toBe(false);

    onReady({ userId: 'u1' }, { seq: 3 });
    expect(state.voiceSttEnabled).toBe(false);
  });
});

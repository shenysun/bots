import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import {
  SttUpstreamError,
  type SttProvider,
} from '../src/voice/stt-provider.js';

function createAudioFormData(
  bytes: Uint8Array,
  mimeType = 'audio/webm',
  filename = 'clip.webm',
): FormData {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), filename);
  return form;
}

async function loginCookie(baseUrl: string, email: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/dev-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, displayName: email }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie');
  expect(setCookie).toBeTruthy();
  return setCookie!.split(';')[0]!;
}

async function loginBearer(baseUrl: string, email: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/dev-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, displayName: email }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { sessionToken?: string };
  expect(body.sessionToken).toBeTruthy();
  return body.sessionToken!;
}

async function waitForConnectionReady(
  baseUrl: string,
  cookieHeader: string,
): Promise<Record<string, unknown>> {
  const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: { cookie: cookieHeader },
  });
  expect(ticketRes.status).toBe(200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/ws?ticket=${encodeURIComponent(ticket)}`;

  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.once('error', reject);
    ws.once('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as {
        type: string;
        event: string;
        payload: Record<string, unknown>;
      };
      ws.close();
      resolve(frame.payload);
    });
  });
}

describe('Primary Seam: POST /api/voice/transcribe & connection.ready.voiceSttEnabled', () => {
  let ctx: BotsServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.app.close();
      ctx = null;
    }
  });

  async function startServer(options: {
    sttProvider?: SttProvider;
    maxAudioBytes?: number;
    nowMs?: () => number;
  } = {}): Promise<string> {
    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-0123456789',
      ENABLE_DEV_LOGIN: 'true',
      ...(options.maxAudioBytes
        ? { VOICE_STT_MAX_AUDIO_BYTES: String(options.maxAudioBytes) }
        : {}),
    });
    ctx = await buildServer({
      env,
      repository: new InMemoryBotsRepository(),
      sttProvider: options.sttProvider,
      voiceNowMs: options.nowMs,
    });
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = ctx.app.server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  it('reports voiceSttEnabled=false and returns 503 when STT is unconfigured', async () => {
    const baseUrl = await startServer();
    const cookie = await loginCookie(baseUrl, 'disabled@example.com');

    const ready = await waitForConnectionReady(baseUrl, cookie);
    expect(ready['voiceSttEnabled']).toBe(false);

    const res = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { cookie },
      body: createAudioFormData(Buffer.from('hello')),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('requires authentication and accepts both cookie and Desktop bearer token', async () => {
    const transcribe = vi.fn<SttProvider['transcribe']>().mockResolvedValue({
      text: 'transcribed text',
      language: 'en',
    });
    const baseUrl = await startServer({ sttProvider: { transcribe } });

    const unauthRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      body: createAudioFormData(Buffer.from('hello')),
    });
    expect(unauthRes.status).toBe(401);

    const cookie = await loginCookie(baseUrl, 'voice-cookie@example.com');
    const ready = await waitForConnectionReady(baseUrl, cookie);
    expect(ready['voiceSttEnabled']).toBe(true);

    const cookieRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { cookie },
      body: createAudioFormData(Buffer.from('hello'), 'audio/webm;codecs=opus'),
    });
    expect(cookieRes.status).toBe(200);
    expect(await cookieRes.json()).toEqual({ text: 'transcribed text', language: 'en' });

    const token = await loginBearer(baseUrl, 'voice-bearer@example.com');
    const bearerRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: createAudioFormData(Buffer.from('hello'), 'audio/ogg'),
    });
    expect(bearerRes.status).toBe(200);
    expect(await bearerRes.json()).toEqual({ text: 'transcribed text', language: 'en' });
  });

  it('rejects disallowed MIME types and empty audio with 400 VALIDATION_ERROR', async () => {
    const transcribe = vi.fn<SttProvider['transcribe']>().mockResolvedValue({ text: 'ok' });
    const baseUrl = await startServer({ sttProvider: { transcribe } });
    const cookie = await loginCookie(baseUrl, 'mime@example.com');

    const badMime = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { cookie },
      body: createAudioFormData(Buffer.from('not-audio'), 'video/webm'),
    });
    expect(badMime.status).toBe(400);
    expect(((await badMime.json()) as { error?: { code?: string } }).error?.code).toBe(
      'VALIDATION_ERROR',
    );

    const empty = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { cookie },
      body: createAudioFormData(Buffer.alloc(0), 'audio/wav'),
    });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error?: { code?: string } }).error?.code).toBe(
      'VALIDATION_ERROR',
    );
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('rejects uploads exceeding the byte cap with 413 PAYLOAD_TOO_LARGE', async () => {
    const transcribe = vi.fn<SttProvider['transcribe']>().mockResolvedValue({ text: 'ok' });
    const baseUrl = await startServer({
      sttProvider: { transcribe },
      maxAudioBytes: 1024,
    });
    const cookie = await loginCookie(baseUrl, 'big@example.com');

    const res = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { cookie },
      body: createAudioFormData(Buffer.alloc(2048, 0x41), 'audio/mpeg'),
    });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe(
      'PAYLOAD_TOO_LARGE',
    );
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('enforces per-user concurrency = 1 and 20 req / 10 min sliding window rate limit', async () => {
    let now = 1_000_000;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;

    const transcribe: SttProvider['transcribe'] = async () => {
      callCount += 1;
      if (callCount === 1) {
        await firstGate;
      }
      return { text: `ok-${callCount}` };
    };

    const baseUrl = await startServer({
      sttProvider: { transcribe },
      nowMs: () => now,
    });
    const cookie = await loginCookie(baseUrl, 'rate@example.com');

    const firstReq = fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { cookie },
      body: createAudioFormData(Buffer.from('1')),
    });
    // Yield so first request acquires the in-flight lock.
    await new Promise((resolve) => setTimeout(resolve, 30));

    const concurrentRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { cookie },
      body: createAudioFormData(Buffer.from('2')),
    });
    expect(concurrentRes.status).toBe(429);
    expect(((await concurrentRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      'RATE_LIMITED',
    );

    releaseFirst();
    expect((await firstReq).status).toBe(200);

    for (let i = 0; i < 19; i++) {
      const res = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: { cookie },
        body: createAudioFormData(Buffer.from('x')),
      });
      expect(res.status).toBe(200);
    }

    const limitedRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { cookie },
      body: createAudioFormData(Buffer.from('overflow')),
    });
    expect(limitedRes.status).toBe(429);
    expect(((await limitedRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      'RATE_LIMITED',
    );

    now += 10 * 60 * 1000 + 1;
    const afterWindowRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { cookie },
      body: createAudioFormData(Buffer.from('recovered')),
    });
    expect(afterWindowRes.status).toBe(200);
  });

  it('maps upstream timeout to 504 REQUEST_TIMEOUT and upstream error to 502 SERVICE_UNAVAILABLE', async () => {
    const transcribe = vi
      .fn<SttProvider['transcribe']>()
      .mockRejectedValueOnce(new SttUpstreamError('TIMEOUT', 'timed out'))
      .mockRejectedValueOnce(new SttUpstreamError('UPSTREAM_ERROR', 'upstream failed', 500));

    const baseUrl = await startServer({ sttProvider: { transcribe } });
    const cookie = await loginCookie(baseUrl, 'errors@example.com');

    const timeoutRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { cookie },
      body: createAudioFormData(Buffer.from('a')),
    });
    expect(timeoutRes.status).toBe(504);
    expect(((await timeoutRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      'REQUEST_TIMEOUT',
    );

    const errRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: { cookie },
      body: createAudioFormData(Buffer.from('b')),
    });
    expect(errRes.status).toBe(502);
    expect(((await errRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      'SERVICE_UNAVAILABLE',
    );
  });
});

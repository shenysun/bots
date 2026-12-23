import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseServerEnv } from '../src/config/env.js';
import { loadServerConfig } from '../src/config/load-config.js';
import {
  OpenAiCompatibleSttProvider,
  SttUpstreamError,
  createSttProviderFromEnv,
} from '../src/voice/stt-provider.js';

const BASE_ENV = {
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-0123456789',
};

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Voice STT env & YAML config', () => {
  it('keeps STT disabled in auto mode when neither apiKey nor baseUrl is configured', () => {
    const env = parseServerEnv(BASE_ENV);
    expect(env.VOICE_STT_PROVIDER).toBe('auto');
    expect(env.VOICE_STT_BASE_URL).toBeUndefined();
    expect(env.VOICE_STT_API_KEY).toBeUndefined();
    expect(env.VOICE_STT_MODEL).toBe('whisper-1');
    expect(env.VOICE_STT_MAX_AUDIO_BYTES).toBe(10 * 1024 * 1024);
    expect(env.VOICE_STT_TIMEOUT_MS).toBe(30_000);
    expect(createSttProviderFromEnv(env)).toBeUndefined();
  });

  it('enables STT in auto mode with a self-hosted baseUrl and no apiKey', async () => {
    const env = parseServerEnv({
      ...BASE_ENV,
      VOICE_STT_BASE_URL: 'http://127.0.0.1:8080/v1',
    });
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ text: '  hello self-hosted  ', language: 'en' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const provider = createSttProviderFromEnv(env, fetchFn);
    expect(provider).toBeInstanceOf(OpenAiCompatibleSttProvider);

    const result = await provider!.transcribe({
      audio: Buffer.from('fake-audio'),
      mimeType: 'audio/webm',
      filename: 'recording.webm',
    });

    expect(result).toEqual({ text: 'hello self-hosted', language: 'en' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:8080/v1/audio/transcriptions');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBeNull();
    expect(init?.body).toBeInstanceOf(FormData);
    expect((init?.body as FormData).get('model')).toBe('whisper-1');
  });

  it('enables STT in auto mode with apiKey and defaults baseUrl to OpenAI', async () => {
    const env = parseServerEnv({
      ...BASE_ENV,
      VOICE_STT_API_KEY: 'sk-test-key',
    });
    const fetchFn = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ text: 'hi cloud' }), { status: 200 }),
    );

    const provider = createSttProviderFromEnv(env, fetchFn);
    expect(provider).toBeDefined();
    await provider!.transcribe({
      audio: Buffer.from('fake'),
      mimeType: 'audio/wav',
      filename: 'a.wav',
    });

    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer sk-test-key');
  });

  it('returns undefined when provider is explicitly disabled even with key/url', () => {
    const env = parseServerEnv({
      ...BASE_ENV,
      VOICE_STT_PROVIDER: 'disabled',
      VOICE_STT_API_KEY: 'sk-test-key',
      VOICE_STT_BASE_URL: 'http://127.0.0.1:8080/v1',
    });
    expect(createSttProviderFromEnv(env)).toBeUndefined();
  });

  it('throws on startup validation when provider is openai_compatible with neither apiKey nor baseUrl', () => {
    expect(() =>
      parseServerEnv({
        ...BASE_ENV,
        VOICE_STT_PROVIDER: 'openai_compatible',
      }),
    ).toThrow(/VOICE_STT_API_KEY|VOICE_STT_BASE_URL/);
  });

  it('loads voice.stt settings from YAML config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bots-voice-yaml-'));
    mkdirSync(join(dir, 'config'), { recursive: true });
    tempDirs.push(dir);
    writeFileSync(
      join(dir, 'config/bots.local.yaml'),
      [
        'auth:',
        '  sessionSecret: yaml-secret-0123456789',
        'voice:',
        '  stt:',
        '    provider: openai_compatible',
        '    baseUrl: http://127.0.0.1:9000/v1',
        '    model: whisper-large-v3',
        '    maxAudioBytes: 5242880',
        '    timeoutMs: 15000',
      ].join('\n'),
    );

    const { env } = loadServerConfig({ rootDir: dir, baseEnv: { NODE_ENV: 'development' } });
    expect(env.VOICE_STT_PROVIDER).toBe('openai_compatible');
    expect(env.VOICE_STT_BASE_URL).toBe('http://127.0.0.1:9000/v1');
    expect(env.VOICE_STT_MODEL).toBe('whisper-large-v3');
    expect(env.VOICE_STT_MAX_AUDIO_BYTES).toBe(5_242_880);
    expect(env.VOICE_STT_TIMEOUT_MS).toBe(15_000);
  });

  it('maps upstream HTTP errors and timeouts to SttUpstreamError', async () => {
    const errProvider = new OpenAiCompatibleSttProvider({
      baseUrl: 'http://127.0.0.1:8080/v1/',
      model: 'whisper-1',
      timeoutMs: 5_000,
      fetchFn: vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        new Response('bad gateway', { status: 502 }),
      ),
    });

    await expect(
      errProvider.transcribe({
        audio: Buffer.from('a'),
        mimeType: 'audio/ogg',
        filename: 'a.ogg',
      }),
    ).rejects.toMatchObject({
      name: 'SttUpstreamError',
      code: 'UPSTREAM_ERROR',
      statusCode: 502,
    });

    const timeoutProvider = new OpenAiCompatibleSttProvider({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'whisper-1',
      timeoutMs: 25,
      fetchFn: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          });
        }),
    });

    await expect(
      timeoutProvider.transcribe({
        audio: Buffer.from('a'),
        mimeType: 'audio/ogg',
        filename: 'a.ogg',
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SttUpstreamError && err.code === 'TIMEOUT',
    );
  });
});

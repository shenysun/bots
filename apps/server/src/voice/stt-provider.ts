import type { VoiceTranscribeResult } from '@bots/protocol';
import type { ServerEnv } from '../config/env.js';

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

export interface SttTranscribeInput {
  readonly audio: Buffer;
  readonly mimeType: string;
  readonly filename: string;
  readonly signal?: AbortSignal;
}

export interface SttProvider {
  transcribe(input: SttTranscribeInput): Promise<VoiceTranscribeResult>;
}

export type SttUpstreamErrorCode = 'TIMEOUT' | 'UPSTREAM_ERROR';

export class SttUpstreamError extends Error {
  constructor(
    readonly code: SttUpstreamErrorCode,
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = 'SttUpstreamError';
  }
}

export interface OpenAiCompatibleSttProviderOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly fetchFn?: typeof globalThis.fetch;
}

export class OpenAiCompatibleSttProvider implements SttProvider {
  private readonly endpointUrl: string;
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(options: OpenAiCompatibleSttProviderOptions) {
    const trimmed = options.baseUrl.replace(/\/+$/, '');
    this.endpointUrl = `${trimmed}/audio/transcriptions`;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  async transcribe(input: SttTranscribeInput): Promise<VoiceTranscribeResult> {
    const form = new FormData();
    const audioBytes = new Uint8Array(
      input.audio.buffer,
      input.audio.byteOffset,
      input.audio.byteLength,
    );
    const copy = new Uint8Array(audioBytes);
    form.append('file', new Blob([copy], { type: input.mimeType }), input.filename);
    form.append('model', this.model);

    const headers: Record<string, string> = {};
    if (this.apiKey) {
      headers['authorization'] = `Bearer ${this.apiKey}`;
    }

    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(new DOMException('STT request timed out', 'TimeoutError'));
    }, this.timeoutMs);
    timer.unref?.();

    const onCallerAbort = () => {
      timeoutController.abort(input.signal?.reason);
    };
    input.signal?.addEventListener('abort', onCallerAbort, { once: true });

    let response: Response;
    try {
      response = await this.fetchFn(this.endpointUrl, {
        method: 'POST',
        headers,
        body: form,
        signal: timeoutController.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new SttUpstreamError('TIMEOUT', 'Voice transcription timed out');
      }
      if (input.signal?.aborted) {
        throw err;
      }
      const message =
        err instanceof Error ? err.message : 'Upstream transcription request failed';
      throw new SttUpstreamError('UPSTREAM_ERROR', message);
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onCallerAbort);
    }

    if (!response.ok) {
      throw new SttUpstreamError(
        'UPSTREAM_ERROR',
        `Upstream transcription failed with HTTP ${response.status}`,
        response.status,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new SttUpstreamError(
        'UPSTREAM_ERROR',
        'Upstream transcription returned invalid JSON',
      );
    }

    if (
      typeof payload !== 'object' ||
      payload === null ||
      typeof (payload as { text?: unknown }).text !== 'string'
    ) {
      throw new SttUpstreamError(
        'UPSTREAM_ERROR',
        'Upstream transcription response missing text field',
      );
    }

    const record = payload as {
      text: string;
      language?: unknown;
      duration?: unknown;
    };
    const result: VoiceTranscribeResult = {
      text: record.text.trim(),
      ...(typeof record.language === 'string' && record.language.length > 0
        ? { language: record.language }
        : {}),
      ...(typeof record.duration === 'number' && Number.isFinite(record.duration) && record.duration >= 0
        ? { durationMs: Math.round(record.duration * 1000) }
        : {}),
    };
    return result;
  }
}

export function createSttProviderFromEnv(
  env: ServerEnv,
  fetchFn?: typeof globalThis.fetch,
): SttProvider | undefined {
  if (env.VOICE_STT_PROVIDER === 'disabled') {
    return undefined;
  }
  if (!env.VOICE_STT_API_KEY && !env.VOICE_STT_BASE_URL) {
    return undefined;
  }
  return new OpenAiCompatibleSttProvider({
    baseUrl: env.VOICE_STT_BASE_URL ?? DEFAULT_OPENAI_BASE_URL,
    apiKey: env.VOICE_STT_API_KEY,
    model: env.VOICE_STT_MODEL,
    timeoutMs: env.VOICE_STT_TIMEOUT_MS,
    fetchFn,
  });
}

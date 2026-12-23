import {
  VoiceTranscribeResultSchema,
  type VoiceTranscribeResult,
} from '@bots/protocol';
import { buildRequestAuth, parseHttpErrorResponse } from './bots-client-http.js';
import type { PlatformBridge } from './platform-bridge.js';

export interface TranscribeAudioOptions {
  filename?: string;
  signal?: AbortSignal;
}

export async function transcribeAudioViaBridge(
  baseUrl: string,
  bridge: PlatformBridge,
  audio: Blob,
  options: TranscribeAudioOptions = {},
): Promise<VoiceTranscribeResult> {
  const filename =
    options.filename ??
    ('name' in audio && typeof (audio as File).name === 'string' && (audio as File).name
      ? (audio as File).name
      : 'recording.webm');

  const form = new FormData();
  form.append('file', audio, filename);

  const auth = await buildRequestAuth(bridge);
  const response = await bridge.fetch(`${baseUrl}/api/voice/transcribe`, {
    method: 'POST',
    body: form,
    credentials: auth.credentials,
    headers: auth.headers,
    signal: options.signal,
  });

  if (!response.ok) {
    throw await parseHttpErrorResponse(response);
  }

  const data: unknown = await response.json();
  return VoiceTranscribeResultSchema.parse(data);
}

import {
  computed,
  onBeforeUnmount,
  ref,
  toValue,
  watch,
  type MaybeRefOrGetter,
} from 'vue';
import type { TranscribeAudioOptions } from '@bots/client-core';
import type { VoiceTranscribeResult } from '@bots/protocol';

export const MAX_VOICE_RECORDING_SECONDS = 120;

export type VoiceInputMode = 'server' | 'browser' | 'unsupported';
export type VoiceInputStatus = 'idle' | 'recording' | 'transcribing';

interface SpeechRecognitionResultItem {
  readonly isFinal: boolean;
  readonly 0?: { readonly transcript?: string };
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { results: ArrayLike<SpeechRecognitionResultItem> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function isElectronRuntime(): boolean {
  if (typeof window !== 'undefined' && 'botsDesktop' in window) {
    return true;
  }
  return typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);
}

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as Record<string, unknown>;
  const ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
  return typeof ctor === 'function' ? (ctor as SpeechRecognitionCtor) : null;
}

function hasMediaRecorderSupport(): boolean {
  return (
    typeof MediaRecorder !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function'
  );
}

function pickAudioMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type));
}

function mimeToFilename(mimeType: string): string {
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base === 'audio/ogg') return 'recording.ogg';
  if (base === 'audio/mp4' || base === 'audio/x-m4a') return 'recording.m4a';
  if (base === 'audio/wav') return 'recording.wav';
  if (base === 'audio/mpeg') return 'recording.mp3';
  if (base === 'audio/flac') return 'recording.flac';
  return 'recording.webm';
}

function formatMicError(err: unknown): string {
  if (err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
    return '无法访问麦克风，请在浏览器或系统设置中允许麦克风权限';
  }
  if (err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
    return '无法访问麦克风，请在浏览器或系统设置中允许麦克风权限';
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return '麦克风录音失败，请重试';
}

export interface UseVoiceInputOptions {
  sessionId: MaybeRefOrGetter<string | null>;
  voiceSttEnabled: MaybeRefOrGetter<boolean>;
  transcribeAudio?: MaybeRefOrGetter<
    ((audio: Blob, options?: TranscribeAudioOptions) => Promise<VoiceTranscribeResult>) | undefined
  >;
  onTranscript: (text: string) => void;
}

export function useVoiceInput(options: UseVoiceInputOptions) {
  const status = ref<VoiceInputStatus>('idle');
  const error = ref<string | null>(null);
  const elapsedSeconds = ref(0);

  let generation = 0;
  let abortController: AbortController | null = null;
  let activeStream: MediaStream | null = null;
  let activeRecorder: MediaRecorder | null = null;
  let activeRecognition: SpeechRecognitionLike | null = null;
  let timerId: ReturnType<typeof setInterval> | null = null;
  let recordedChunks: Blob[] = [];
  let browserTranscript = '';
  let submittingRecorder = false;

  const mode = computed<VoiceInputMode>(() => {
    const serverEnabled = Boolean(toValue(options.voiceSttEnabled));
    const hasTranscribe = typeof toValue(options.transcribeAudio) === 'function';
    if (serverEnabled && hasTranscribe && hasMediaRecorderSupport()) {
      return 'server';
    }
    if (!isElectronRuntime() && getSpeechRecognitionCtor() !== null) {
      return 'browser';
    }
    return 'unsupported';
  });

  function clearTimer(): void {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  function stopStreamTracks(stream: MediaStream | null): void {
    if (!stream) return;
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore track cleanup errors
      }
    }
  }

  function startTimer(token: number): void {
    clearTimer();
    elapsedSeconds.value = 0;
    timerId = setInterval(() => {
      if (token !== generation) {
        clearTimer();
        return;
      }
      elapsedSeconds.value += 1;
      if (elapsedSeconds.value >= MAX_VOICE_RECORDING_SECONDS) {
        stopAndSubmit();
      }
    }, 1000);
  }

  function cancel(): void {
    generation += 1;
    clearTimer();
    submittingRecorder = false;

    if (abortController) {
      abortController.abort();
      abortController = null;
    }

    const recorder = activeRecorder;
    activeRecorder = null;
    if (recorder && recorder.state !== 'inactive') {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try {
        recorder.stop();
      } catch {
        // ignore
      }
    }

    stopStreamTracks(activeStream);
    activeStream = null;

    const recognition = activeRecognition;
    activeRecognition = null;
    if (recognition) {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      try {
        recognition.abort();
      } catch {
        // ignore
      }
    }

    recordedChunks = [];
    browserTranscript = '';
    elapsedSeconds.value = 0;
    status.value = 'idle';
  }

  async function uploadRecordedAudio(
    token: number,
    blob: Blob,
    mimeType: string,
  ): Promise<void> {
    const transcribe = toValue(options.transcribeAudio);
    if (!transcribe) {
      if (token === generation) {
        status.value = 'idle';
        error.value = '当前环境暂不支持语音转写';
      }
      return;
    }

    const controller = new AbortController();
    abortController = controller;
    status.value = 'transcribing';

    try {
      const result = await transcribe(blob, {
        filename: mimeToFilename(mimeType),
        signal: controller.signal,
      });
      if (token !== generation || controller.signal.aborted) {
        return;
      }
      const text = result.text.trim();
      if (text.length > 0) {
        options.onTranscript(text);
      }
      status.value = 'idle';
    } catch (err) {
      if (token !== generation || controller.signal.aborted) {
        return;
      }
      status.value = 'idle';
      error.value = err instanceof Error && err.message ? err.message : '语音转写失败，请重试';
    } finally {
      if (abortController === controller) {
        abortController = null;
      }
    }
  }

  function stopAndSubmit(): void {
    if (status.value !== 'recording') return;
    clearTimer();

    if (activeRecorder) {
      submittingRecorder = true;
      if (activeRecorder.state !== 'inactive') {
        activeRecorder.stop();
      }
      return;
    }

    if (activeRecognition) {
      const recognition = activeRecognition;
      activeRecognition = null;
      try {
        recognition.stop();
      } catch {
        // ignore
      }
      const text = browserTranscript.trim();
      browserTranscript = '';
      elapsedSeconds.value = 0;
      status.value = 'idle';
      if (text.length > 0) {
        options.onTranscript(text);
      }
    }
  }

  async function startServerRecording(token: number): Promise<void> {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (token !== generation) return;
      error.value = formatMicError(err);
      status.value = 'idle';
      return;
    }

    if (token !== generation) {
      stopStreamTracks(stream);
      return;
    }

    activeStream = stream;
    recordedChunks = [];
    submittingRecorder = false;

    const preferredMime = pickAudioMimeType();
    const recorder = preferredMime
      ? new MediaRecorder(stream, { mimeType: preferredMime })
      : new MediaRecorder(stream);
    activeRecorder = recorder;

    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) {
        recordedChunks.push(event.data);
      }
    };

    recorder.onerror = () => {
      if (token !== generation) return;
      cancel();
      error.value = '录音过程中发生错误，请重试';
    };

    recorder.onstop = () => {
      const shouldSubmit = submittingRecorder && token === generation;
      submittingRecorder = false;
      activeRecorder = null;
      stopStreamTracks(activeStream);
      activeStream = null;

      if (!shouldSubmit) {
        recordedChunks = [];
        return;
      }

      const mimeType = recorder.mimeType || preferredMime || 'audio/webm';
      const blob = new Blob(recordedChunks, { type: mimeType });
      recordedChunks = [];
      elapsedSeconds.value = 0;

      if (blob.size === 0) {
        status.value = 'idle';
        error.value = '未录制到有效音频，请重试';
        return;
      }

      void uploadRecordedAudio(token, blob, mimeType);
    };

    recorder.start();
    status.value = 'recording';
    startTimer(token);
  }

  function startBrowserRecognition(token: number): void {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;

    const recognition = new Ctor();
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.lang = (typeof navigator !== 'undefined' && navigator.language) || 'zh-CN';
    browserTranscript = '';
    activeRecognition = recognition;

    recognition.onresult = (event) => {
      if (token !== generation) return;
      const parts: string[] = [];
      for (let i = 0; i < event.results.length; i += 1) {
        const res = event.results[i];
        if (res?.isFinal && res[0]?.transcript) {
          parts.push(res[0].transcript.trim());
        }
      }
      browserTranscript = parts.filter(Boolean).join(' ');
    };

    recognition.onerror = (event) => {
      if (token !== generation) return;
      const code = event.error;
      cancel();
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        error.value = '无法访问麦克风，请允许麦克风权限';
      } else if (code !== 'aborted' && code !== 'no-speech') {
        error.value = '浏览器语音识别失败，请重试';
      }
    };

    recognition.onend = () => {
      if (token !== generation) return;
      activeRecognition = null;
      clearTimer();
      const text = browserTranscript.trim();
      browserTranscript = '';
      elapsedSeconds.value = 0;
      status.value = 'idle';
      if (text.length > 0) {
        options.onTranscript(text);
      }
    };

    try {
      recognition.start();
      status.value = 'recording';
      startTimer(token);
    } catch (err) {
      if (token !== generation) return;
      cancel();
      error.value = formatMicError(err);
    }
  }

  function start(): void {
    if (mode.value === 'unsupported' || status.value !== 'idle') return;
    error.value = null;
    const token = ++generation;
    if (mode.value === 'server') {
      void startServerRecording(token);
    } else {
      startBrowserRecognition(token);
    }
  }

  function clearError(): void {
    error.value = null;
  }

  watch(
    () => toValue(options.sessionId),
    () => {
      cancel();
      error.value = null;
    },
  );

  onBeforeUnmount(() => {
    cancel();
  });

  return {
    mode,
    status,
    error,
    elapsedSeconds,
    maxDurationSeconds: MAX_VOICE_RECORDING_SECONDS,
    start,
    stopAndSubmit,
    cancel,
    clearError,
  };
}

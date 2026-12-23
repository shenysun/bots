import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientApiError } from '@bots/client-core';
import type { VoiceTranscribeResult } from '@bots/protocol';
import ChatComposer from '../src/components/ChatComposer.vue';

class FakeMediaStreamTrack {
  stop = vi.fn();
}

class FakeMediaStream {
  tracks: FakeMediaStreamTrack[];
  constructor(count = 1) {
    this.tracks = Array.from({ length: count }, () => new FakeMediaStreamTrack());
  }
  getTracks() {
    return this.tracks;
  }
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported = vi.fn(() => true);

  mimeType = 'audio/webm';
  state: 'inactive' | 'recording' = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly stream: FakeMediaStream;

  constructor(stream: FakeMediaStream) {
    this.stream = stream;
    FakeMediaRecorder.instances.push(this);
  }

  start(): void {
    this.state = 'recording';
  }

  stop(): void {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['audio-bytes'], { type: 'audio/webm' }) });
    this.onstop?.();
  }
}

class FakeSpeechRecognition {
  static instances: FakeSpeechRecognition[] = [];
  continuous = false;
  interimResults = false;
  lang = '';
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: { error?: string }) => void) | null = null;
  onend: (() => void) | null = null;
  aborted = false;
  stopped = false;

  constructor() {
    FakeSpeechRecognition.instances.push(this);
  }

  start(): void {
    // no-op
  }

  stop(): void {
    this.stopped = true;
    this.onend?.();
  }

  abort(): void {
    this.aborted = true;
    this.onend?.();
  }

  emitTranscript(text: string): void {
    this.onresult?.({
      results: [
        Object.assign([{ transcript: text }], { isFinal: true }),
      ],
    });
  }
}

function installMediaRecorder(stream = new FakeMediaStream(2)) {
  const getUserMedia = vi.fn(async () => stream);
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia },
    configurable: true,
  });
  return { getUserMedia, stream };
}

function removeMediaRecorder() {
  delete (globalThis as Record<string, unknown>).MediaRecorder;
  Object.defineProperty(navigator, 'mediaDevices', {
    value: undefined,
    configurable: true,
  });
}

function installSpeechRecognition() {
  Object.defineProperty(window, 'SpeechRecognition', {
    value: FakeSpeechRecognition,
    configurable: true,
  });
}

function removeSpeechRecognition() {
  delete (window as unknown as Record<string, unknown>).SpeechRecognition;
  delete (window as unknown as Record<string, unknown>).webkitSpeechRecognition;
}

describe('ChatComposer hybrid STT voice input', () => {
  afterEach(() => {
    FakeMediaRecorder.instances = [];
    FakeSpeechRecognition.instances = [];
    removeMediaRecorder();
    removeSpeechRecognition();
    delete (window as unknown as Record<string, unknown>).botsDesktop;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('hides microphone button when neither server STT nor browser SpeechRecognition is available', () => {
    removeMediaRecorder();
    removeSpeechRecognition();

    const wrapper = mount(ChatComposer, {
      props: {
        sessionId: 'bot-1',
        isGroupSession: false,
        wsStatus: 'connected',
        voiceSttEnabled: false,
      },
    });

    expect(wrapper.find('[data-testid="composer-voice-btn"]').exists()).toBe(false);
  });

  it('records, transcribes, and appends transcript to draft without auto-sending in server mode', async () => {
    const { getUserMedia, stream } = installMediaRecorder();
    let resolveTranscribe!: (res: VoiceTranscribeResult) => void;
    const transcribeAudio = vi.fn(
      () =>
        new Promise<VoiceTranscribeResult>((resolve) => {
          resolveTranscribe = resolve;
        }),
    );

    const wrapper = mount(ChatComposer, {
      props: {
        sessionId: 'bot-1',
        isGroupSession: false,
        wsStatus: 'connected',
        voiceSttEnabled: true,
        transcribeAudio,
      },
    });

    const input = wrapper.get<HTMLTextAreaElement>('[data-testid="chat-input"]');
    await input.setValue('已有草稿');

    await wrapper.get('[data-testid="composer-voice-btn"]').trigger('click');
    await flushPromises();

    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(wrapper.find('[data-testid="composer-voice-stop-btn"]').exists()).toBe(true);

    await wrapper.get('[data-testid="composer-voice-stop-btn"]').trigger('click');
    await flushPromises();

    // Tracks stopped immediately after stopping recording
    for (const track of stream.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }
    expect(wrapper.find('[data-testid="composer-voice-transcribing"]').exists()).toBe(true);
    expect(transcribeAudio).toHaveBeenCalledTimes(1);

    resolveTranscribe({ text: '语音补充内容', durationMs: 1800 });
    await flushPromises();

    expect(input.element.value).toBe('已有草稿 语音补充内容');
    expect(wrapper.emitted('sendMessage')).toBeUndefined();
    expect(wrapper.find('[data-testid="composer-voice-btn"]').exists()).toBe(true);
  });

  it('auto-stops recording at the 120-second cap and submits transcription', async () => {
    vi.useFakeTimers();
    installMediaRecorder();
    const transcribeAudio = vi.fn(async () => ({ text: '超时自动提交' }));

    const wrapper = mount(ChatComposer, {
      props: {
        sessionId: 'bot-1',
        isGroupSession: false,
        wsStatus: 'connected',
        voiceSttEnabled: true,
        transcribeAudio,
      },
    });

    await wrapper.get('[data-testid="composer-voice-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="composer-voice-stop-btn"]').exists()).toBe(true);

    await vi.advanceTimersByTimeAsync(119_000);
    expect(transcribeAudio).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();

    expect(transcribeAudio).toHaveBeenCalledTimes(1);
    expect(wrapper.get<HTMLTextAreaElement>('[data-testid="chat-input"]').element.value).toBe(
      '超时自动提交',
    );
  });

  it('surfaces inline errors when microphone permission is denied or upload fails', async () => {
    const getUserMedia = vi.fn<() => Promise<FakeMediaStream>>(async () => {
      throw new DOMException('Permission denied', 'NotAllowedError');
    });
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia },
      configurable: true,
    });

    const transcribeAudio = vi.fn(async () => {
      throw new ClientApiError('RATE_LIMITED', '请求过于频繁，请稍后再试', 429);
    });

    const wrapper = mount(ChatComposer, {
      props: {
        sessionId: 'bot-1',
        isGroupSession: false,
        wsStatus: 'connected',
        voiceSttEnabled: true,
        transcribeAudio,
      },
    });

    await wrapper.get('[data-testid="composer-voice-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="composer-voice-error"]').text()).toContain('麦克风');

    // Now allow mic and fail upload with 429
    getUserMedia.mockResolvedValueOnce(new FakeMediaStream(1));
    await wrapper.get('[data-testid="composer-voice-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="composer-voice-stop-btn"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-testid="composer-voice-error"]').text()).toContain('请求过于频繁');
  });

  it('falls back to browser SpeechRecognition when server STT is disabled on non-Electron web', async () => {
    removeMediaRecorder();
    installSpeechRecognition();

    const wrapper = mount(ChatComposer, {
      props: {
        sessionId: 'bot-1',
        isGroupSession: false,
        wsStatus: 'connected',
        voiceSttEnabled: false,
      },
    });

    expect(wrapper.find('[data-testid="composer-voice-btn"]').exists()).toBe(true);
    await wrapper.get('[data-testid="composer-voice-btn"]').trigger('click');
    await flushPromises();

    const rec = FakeSpeechRecognition.instances[0]!;
    expect(rec).toBeDefined();
    rec.emitTranscript('浏览器识别文字');
    await wrapper.get('[data-testid="composer-voice-stop-btn"]').trigger('click');
    await flushPromises();

    expect(wrapper.get<HTMLTextAreaElement>('[data-testid="chat-input"]').element.value).toBe(
      '浏览器识别文字',
    );
    expect(wrapper.emitted('sendMessage')).toBeUndefined();
  });

  it('hides browser SpeechRecognition fallback inside Electron desktop', () => {
    removeMediaRecorder();
    installSpeechRecognition();
    Object.defineProperty(window, 'botsDesktop', {
      value: {},
      configurable: true,
    });

    const wrapper = mount(ChatComposer, {
      props: {
        sessionId: 'bot-1',
        isGroupSession: false,
        wsStatus: 'connected',
        voiceSttEnabled: false,
      },
    });

    expect(wrapper.find('[data-testid="composer-voice-btn"]').exists()).toBe(false);
  });

  it('aborts in-flight transcription and discards late callback on session switch', async () => {
    installMediaRecorder();
    let capturedSignal: AbortSignal | undefined;
    let resolveTranscribe!: (res: VoiceTranscribeResult) => void;
    const transcribeAudio = vi.fn(
      (_blob: Blob, options?: { signal?: AbortSignal }) => {
        capturedSignal = options?.signal;
        return new Promise<VoiceTranscribeResult>((resolve) => {
          resolveTranscribe = resolve;
        });
      },
    );

    const wrapper = mount(ChatComposer, {
      props: {
        sessionId: 'bot-1',
        isGroupSession: false,
        wsStatus: 'connected',
        voiceSttEnabled: true,
        transcribeAudio,
      },
    });

    await wrapper.get('[data-testid="composer-voice-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="composer-voice-stop-btn"]').trigger('click');
    await flushPromises();

    expect(capturedSignal?.aborted).toBe(false);

    // Switch session mid-transcription
    await wrapper.setProps({ sessionId: 'bot-2' });
    await flushPromises();
    expect(capturedSignal?.aborted).toBe(true);

    // Late resolution must not leak into bot-2's draft
    resolveTranscribe({ text: '过期会话文字' });
    await flushPromises();
    expect(wrapper.get<HTMLTextAreaElement>('[data-testid="chat-input"]').element.value).toBe('');
  });

  it('stops MediaStream tracks and recorder on unmount', async () => {
    const { stream } = installMediaRecorder();
    const wrapper = mount(ChatComposer, {
      props: {
        sessionId: 'bot-1',
        isGroupSession: false,
        wsStatus: 'connected',
        voiceSttEnabled: true,
        transcribeAudio: vi.fn(async () => ({ text: 'ignored' })),
      },
    });

    await wrapper.get('[data-testid="composer-voice-btn"]').trigger('click');
    await flushPromises();

    wrapper.unmount();

    for (const track of stream.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }
    expect(FakeMediaRecorder.instances[0]!.state).toBe('inactive');
  });
});

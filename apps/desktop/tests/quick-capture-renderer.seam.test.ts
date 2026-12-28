// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WS_READY_STATE,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '@bots/client-core';
import type {
  DesktopClipboardImageResult,
  DesktopQuickCaptureInteractionState,
  DesktopScreenCaptureResult,
  GroupDto,
  UserDto,
  WsFrame,
  WsReqFrame,
} from '@bots/protocol';
import QuickCaptureApp from '../src/renderer/QuickCaptureApp.vue';
import type { DesktopHostBridge } from '../src/shared/ipc.js';

const USER_1: UserDto = {
  id: 'user-qc-1',
  email: 'qc@bots.local',
  displayName: 'Quick Capturer',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const DEFAULT_BOT = {
  id: 'bot-prime',
  userId: USER_1.id,
  name: 'Prime',
  description: 'Default bot',
  avatar: 'sparkles',
  systemPrompt: 'Helpful',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: false,
  targetPreference: 'auto' as const,
  skillIds: [] as string[],
  secretIds: [],
  isDefault: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const OPS_BOT = {
  ...DEFAULT_BOT,
  id: 'bot-ops',
  name: 'Ops Bot',
  isDefault: false,
};

const DESIGN_GROUP: GroupDto = {
  id: 'group-design',
  userId: USER_1.id,
  name: 'Design Crew',
  description: 'Design group',
  memberBotIds: [DEFAULT_BOT.id, OPS_BOT.id],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// 1x1 transparent PNG in base64
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

class FakeQuickCaptureWs implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(
    private readonly onReq: (socket: FakeQuickCaptureWs, frame: WsReqFrame) => void,
    voiceSttEnabled = true,
  ) {
    queueMicrotask(() => {
      if (this.readyState === WS_READY_STATE.CLOSED) return;
      this.readyState = WS_READY_STATE.OPEN;
      this.onopen?.({});
      this.deliver({
        type: 'event',
        event: 'connection.ready',
        payload: {
          user: USER_1,
          connectionId: 'conn-qc-1',
          voiceSttEnabled,
        },
      });
    });
  }

  deliver(frame: WsFrame): void {
    if (this.readyState === WS_READY_STATE.OPEN) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
  }

  send(data: string): void {
    const req = JSON.parse(data) as WsReqFrame;
    queueMicrotask(() => this.onReq(this, req));
  }

  close(code = 1000, reason = ''): void {
    this.readyState = WS_READY_STATE.CLOSED;
    this.onclose?.({ code, reason });
  }
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for Quick Capture condition');
}

function createHarness(options: {
  initialToken?: string | null;
  voiceSttEnabled?: boolean;
  delayGroups?: Promise<void>;
  onSend?: (
    socket: FakeQuickCaptureWs,
    frame: WsReqFrame,
    params: { sessionId: string; content: string; clientMessageId?: string; attachmentIds?: string[] },
  ) => void;
  onTranscribe?: (signal: AbortSignal | null | undefined) => Promise<Response>;
  clipboardResult?: DesktopClipboardImageResult;
  screenResult?: DesktopScreenCaptureResult;
} = {}) {
  let token = options.initialToken !== undefined ? options.initialToken : 'tok-qc-1';
  let hideCount = 0;
  let openMainCount = 0;
  let meCallCount = 0;
  const uploadCalls: string[] = [];
  const interactionStates: DesktopQuickCaptureInteractionState[] = [];
  const sessionUpdatedListeners = new Set<() => void>();
  const sessionClearedListeners = new Set<() => void>();
  const hiddenListeners = new Set<() => void>();
  const sentFrames: Array<{
    sessionId: string;
    content: string;
    clientMessageId?: string;
    attachmentIds?: string[];
  }> = [];

  const hostBridge: DesktopHostBridge = {
    getRuntimeInfo: async () => ({
      machineId: 'machine-qc-1',
      hostMode: 'desktop_host',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverWsUrl: 'ws://127.0.0.1:3000/ws',
      credentialEncryptionAvailable: true,
    }),
    getSessionToken: async () => token,
    setSessionToken: async (next) => {
      token = next;
    },
    clearSessionToken: async () => {
      token = null;
    },
    setHostMode: async (mode) => mode,
    hideQuickCapture: async () => {
      hideCount += 1;
    },
    openMainWindow: async () => {
      openMainCount += 1;
    },
    readClipboardImage: async () =>
      options.clipboardResult ?? {
        ok: true,
        dataBase64: TINY_PNG_BASE64,
        mimeType: 'image/png',
        byteLength: 68,
        width: 1,
        height: 1,
      },
    captureScreen: async () =>
      options.screenResult ?? {
        ok: true,
        dataBase64: TINY_PNG_BASE64,
        mimeType: 'image/png',
        byteLength: 68,
        width: 1,
        height: 1,
        displayId: 'display-1',
      },
    setQuickCaptureInteractionState: async (state) => {
      interactionStates.push(state);
    },
    onHostModeUpdated: () => () => undefined,
    onSessionCleared: (listener) => {
      sessionClearedListeners.add(listener);
      return () => sessionClearedListeners.delete(listener);
    },
    onSessionUpdated: (listener) => {
      sessionUpdatedListeners.add(listener);
      return () => sessionUpdatedListeners.delete(listener);
    },
    onNavigateSession: () => () => undefined,
    onQuickCaptureHidden: (listener) => {
      hiddenListeners.add(listener);
      return () => hiddenListeners.delete(listener);
    },
  };

  let attachmentSeq = 0;
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const auth = new Headers(init?.headers).get('authorization');
    const isAuthed = token !== null && auth === `Bearer ${token}`;

    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    if (path === '/healthz') {
      return json(200, { ok: true, service: 'bots-server', devLoginEnabled: true });
    }
    if (path === '/api/auth/me') {
      meCallCount += 1;
      return isAuthed
        ? json(200, { user: USER_1 })
        : json(401, { error: { code: 'UNAUTHORIZED', message: 'Not signed in' } });
    }
    if (path === '/api/auth/ws-ticket') {
      return isAuthed
        ? json(200, {
            ticket: 'ws-ticket-qc',
            expiresAt: '2026-01-01T00:01:00.000Z',
            purpose: 'client',
          })
        : json(401, { error: { code: 'UNAUTHORIZED', message: 'Not signed in' } });
    }
    if (path === '/api/attachments') {
      attachmentSeq += 1;
      uploadCalls.push(`att-${attachmentSeq}`);
      return json(201, {
        id: `att-${attachmentSeq}`,
        kind: 'image',
        filename: 'capture.png',
        mimeType: 'image/png',
        sizeBytes: 68,
        url: `/api/attachments/att-${attachmentSeq}`,
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    }
    if (path === '/api/voice/transcribe') {
      if (options.onTranscribe) {
        return options.onTranscribe(init?.signal);
      }
      return json(200, { text: 'hello voice' });
    }
    return json(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  };

  const createSocket = (): WebSocketLike =>
    new FakeQuickCaptureWs((socket, frame) => {
      switch (frame.method) {
        case 'bots.list':
          socket.deliver({
            type: 'res',
            id: frame.id,
            ok: true,
            data: { bots: [DEFAULT_BOT, OPS_BOT] },
          });
          break;
        case 'groups.list':
          void (async () => {
            if (options.delayGroups) {
              await options.delayGroups;
            }
            socket.deliver({
              type: 'res',
              id: frame.id,
              ok: true,
              data: { groups: [DESIGN_GROUP] },
            });
          })();
          break;
        case 'machines.list':
          socket.deliver({ type: 'res', id: frame.id, ok: true, data: { machines: [] } });
          break;
        case 'chat.messages.list': {
          const listParams = frame.params as { sessionId: string };
          socket.deliver({
            type: 'res',
            id: frame.id,
            ok: true,
            data: { sessionId: listParams.sessionId, messages: [] },
          });
          break;
        }
        case 'chat.subscribe': {
          const subParams = frame.params as { sessionId: string };
          socket.deliver({
            type: 'res',
            id: frame.id,
            ok: true,
            data: {
              mode: 'snapshot',
              sessionId: subParams.sessionId,
              runId: null,
              status: null,
            },
          });
          break;
        }
        case 'connectors.list':
          socket.deliver({ type: 'res', id: frame.id, ok: true, data: { connectors: [] } });
          break;
        case 'routines.list':
          socket.deliver({ type: 'res', id: frame.id, ok: true, data: { routines: [] } });
          break;
        case 'memories.list':
          socket.deliver({ type: 'res', id: frame.id, ok: true, data: { memories: [] } });
          break;
        case 'artifacts.list':
          socket.deliver({ type: 'res', id: frame.id, ok: true, data: { artifacts: [] } });
          break;
        case 'skills.list':
          socket.deliver({ type: 'res', id: frame.id, ok: true, data: { skills: [] } });
          break;
        case 'chat.send': {
          const params = frame.params as {
            sessionId: string;
            content: string;
            clientMessageId?: string;
            attachmentIds?: string[];
          };
          sentFrames.push(params);
          if (options.onSend) {
            options.onSend(socket, frame, params);
            return;
          }
          socket.deliver({
            type: 'res',
            id: frame.id,
            ok: true,
            data: {
              runId: 'run-qc-1',
              sessionId: params.sessionId,
              deduplicated: false,
            },
          });
          break;
        }
      }
    }, options.voiceSttEnabled ?? true);

  return {
    hostBridge,
    fakeFetch,
    createSocket,
    uploadCalls,
    sentFrames,
    interactionStates,
    getHideCount: () => hideCount,
    getOpenMainCount: () => openMainCount,
    getMeCallCount: () => meCallCount,
    setToken: (next: string | null) => {
      token = next;
    },
    emitSessionUpdated: () => {
      for (const l of sessionUpdatedListeners) l();
    },
    emitSessionCleared: () => {
      for (const l of sessionClearedListeners) l();
    },
    emitHidden: () => {
      for (const l of hiddenListeners) l();
    },
  };
}

describe('QuickCaptureApp renderer seam', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('restores last-used Group target per user only after both bots and groups finish loading, and falls back when missing', async () => {
    window.localStorage.setItem(
      `bots:quick-capture:last-target:${USER_1.id}`,
      DESIGN_GROUP.id,
    );

    let resolveGroups!: () => void;
    const delayGroups = new Promise<void>((resolve) => {
      resolveGroups = resolve;
    });

    const harness = createHarness({ delayGroups });
    const wrapper = mount(QuickCaptureApp, {
      props: {
        hostBridge: harness.hostBridge,
        customFetch: harness.fakeFetch,
        customCreateWebSocket: harness.createSocket,
      },
    });

    // Release groups after bots have had a chance to arrive
    await new Promise((r) => setTimeout(r, 40));
    resolveGroups();

    await waitUntil(() => {
      const btn = wrapper.find('[data-testid="qc-target-picker-btn"]');
      return btn.exists() && btn.text().includes('Design Crew');
    });
    wrapper.unmount();

    // Missing/deleted persisted target falls back to default Bot
    window.localStorage.setItem(
      `bots:quick-capture:last-target:${USER_1.id}`,
      'deleted-group-id',
    );
    const harness2 = createHarness();
    const wrapper2 = mount(QuickCaptureApp, {
      props: {
        hostBridge: harness2.hostBridge,
        customFetch: harness2.fakeFetch,
        customCreateWebSocket: harness2.createSocket,
      },
    });
    await waitUntil(() => {
      const btn = wrapper2.find('[data-testid="qc-target-picker-btn"]');
      return btn.exists() && btn.text().includes('Prime');
    });
    wrapper2.unmount();
  });

  it('attaches clipboard and screen captures with preview-before-send, uploads on Enter, clears draft, and hides on ACK', async () => {
    const harness = createHarness();
    const wrapper = mount(QuickCaptureApp, {
      props: {
        hostBridge: harness.hostBridge,
        customFetch: harness.fakeFetch,
        customCreateWebSocket: harness.createSocket,
      },
    });

    await waitUntil(() => wrapper.find('[data-testid="qc-clipboard-btn"]').exists());

    await wrapper.get('[data-testid="qc-clipboard-btn"]').trigger('click');
    await wrapper.get('[data-testid="qc-screen-btn"]').trigger('click');

    await waitUntil(
      () => wrapper.findAll('[data-testid="pending-attachment-item"]').length === 2,
    );
    // Preview-before-send: nothing uploaded yet!
    expect(harness.uploadCalls).toHaveLength(0);
    expect(wrapper.findAll('[data-testid="pending-attachment-thumb"]')).toHaveLength(2);

    const textarea = wrapper.get('[data-testid="qc-input"]');
    await textarea.setValue('Look at these captures');
    // Shift+Enter must NOT send
    await textarea.trigger('keydown', { key: 'Enter', shiftKey: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(harness.sentFrames).toHaveLength(0);

    // Enter uploads both attachments and dispatches chat.send
    await textarea.trigger('keydown', { key: 'Enter', shiftKey: false });
    await waitUntil(() => harness.getHideCount() === 1);

    expect(harness.uploadCalls).toEqual(['att-1', 'att-2']);
    expect(harness.sentFrames).toHaveLength(1);
    expect(harness.sentFrames[0]?.content).toBe('Look at these captures');
    expect(harness.sentFrames[0]?.attachmentIds).toEqual(['att-1', 'att-2']);
    expect((textarea.element as HTMLTextAreaElement).value).toBe('');
    expect(wrapper.findAll('[data-testid="pending-attachment-item"]')).toHaveLength(0);

    // Escape hides Quick Capture
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(harness.getHideCount()).toBe(2);

    wrapper.unmount();
  });

  it('keeps stable pendingClientMessageId across lost-ACK retry and rotates on draft mutation', async () => {
    let attempts = 0;
    const harness = createHarness({
      onSend: (socket, frame, params) => {
        attempts += 1;
        if (attempts === 1) {
          socket.deliver({
            type: 'res',
            id: frame.id,
            ok: false,
            error: { code: 'INTERNAL_ERROR', message: 'Network dropped' },
          });
          return;
        }
        socket.deliver({
          type: 'res',
          id: frame.id,
          ok: true,
          data: {
            runId: 'run-retry-1',
            sessionId: params.sessionId,
            deduplicated: attempts === 2,
          },
        });
      },
    });

    const wrapper = mount(QuickCaptureApp, {
      props: {
        hostBridge: harness.hostBridge,
        customFetch: harness.fakeFetch,
        customCreateWebSocket: harness.createSocket,
      },
    });

    await waitUntil(() => wrapper.find('[data-testid="qc-input"]').exists());
    const textarea = wrapper.get('[data-testid="qc-input"]');
    await textarea.setValue('Idempotent note');
    await textarea.trigger('keydown', { key: 'Enter', shiftKey: false });

    // First attempt fails -> inline error shown & suppressBlurHide=true
    await waitUntil(() => wrapper.find('[data-testid="qc-inline-error"]').exists());
    expect(harness.interactionStates.at(-1)).toEqual({ suppressBlurHide: true });
    expect(harness.getHideCount()).toBe(0);

    // Retry same draft -> reuses exact clientMessageId
    await wrapper.get('[data-testid="qc-send-btn"]').trigger('click');
    await waitUntil(() => harness.getHideCount() === 1);

    expect(harness.sentFrames).toHaveLength(2);
    expect(harness.sentFrames[0]?.clientMessageId).toBeTruthy();
    expect(harness.sentFrames[1]?.clientMessageId).toBe(
      harness.sentFrames[0]?.clientMessageId,
    );
    expect(harness.interactionStates.at(-1)).toEqual({ suppressBlurHide: false });

    // After ACK, next message gets a new clientMessageId
    await textarea.setValue('Second note');
    await textarea.trigger('keydown', { key: 'Enter', shiftKey: false });
    await waitUntil(() => harness.getHideCount() === 2);
    expect(harness.sentFrames[2]?.clientMessageId).not.toBe(
      harness.sentFrames[0]?.clientMessageId,
    );

    wrapper.unmount();
  });

  it('cancels active voice recording and aborts in-flight STT on QUICK_CAPTURE_HIDDEN and syncs suppressBlurHide', async () => {
    const trackStop = vi.fn();
    let aborted = false;
    let recorderInstance: FakeMediaRecorder | null = null;

    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state: 'inactive' | 'recording' = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        recorderInstance = this;
      }
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        this.ondataavailable?.({ data: new Blob(['audio-bytes'], { type: 'audio/webm' }) });
        this.onstop?.();
      }
    }

    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: trackStop }],
        })),
      },
    });

    let resolveTranscribe!: (res: Response) => void;
    const harness = createHarness({
      voiceSttEnabled: true,
      onTranscribe: (signal) =>
        new Promise<Response>((resolve, reject) => {
          resolveTranscribe = resolve;
          signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    });

    const wrapper = mount(QuickCaptureApp, {
      props: {
        hostBridge: harness.hostBridge,
        customFetch: harness.fakeFetch,
        customCreateWebSocket: harness.createSocket,
      },
    });

    await waitUntil(() => wrapper.find('[data-testid="qc-voice-btn"]').exists());

    // Start recording -> suppressBlurHide becomes true
    await wrapper.get('[data-testid="qc-voice-btn"]').trigger('click');
    await waitUntil(() =>
      wrapper.get('[data-testid="qc-voice-btn"]').text().includes('停止录音'),
    );
    expect(harness.interactionStates.at(-1)).toEqual({ suppressBlurHide: true });

    // Stop recording -> starts in-flight STT
    await wrapper.get('[data-testid="qc-voice-btn"]').trigger('click');
    await waitUntil(() =>
      wrapper.get('[data-testid="qc-voice-btn"]').text().includes('转写中'),
    );
    expect(recorderInstance).not.toBeNull();
    expect(trackStop).toHaveBeenCalled();

    // Hide Quick Capture -> aborts in-flight STT immediately (main already resets its suppressBlurHide flag).
    const interactionCountBeforeHide = harness.interactionStates.length;
    harness.emitHidden();
    await waitUntil(() => aborted === true);
    expect(harness.interactionStates.slice(interactionCountBeforeHide)).toEqual([]);
    resolveTranscribe(
      new Response(JSON.stringify({ text: 'late transcript' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect((wrapper.get('[data-testid="qc-input"]').element as HTMLTextAreaElement).value).toBe(
      '',
    );

    wrapper.unmount();
  });

  it('shows compact sign-in prompt calling openMainWindow() when signed out and re-initializes on SESSION_UPDATED', async () => {
    const harness = createHarness({ initialToken: null });
    const wrapper = mount(QuickCaptureApp, {
      props: {
        hostBridge: harness.hostBridge,
        customFetch: harness.fakeFetch,
        customCreateWebSocket: harness.createSocket,
      },
    });

    await waitUntil(() => wrapper.find('[data-testid="qc-signed-out"]').exists());
    await wrapper.get('[data-testid="qc-open-main-btn"]').trigger('click');
    expect(harness.getOpenMainCount()).toBe(1);

    // Main window signs in and broadcasts SESSION_UPDATED
    harness.setToken('tok-qc-2');
    harness.emitSessionUpdated();
    await waitUntil(() => wrapper.find('[data-testid="qc-input"]').exists());

    // Subsequent SESSION_UPDATED while already authenticated should not re-call /api/auth/me
    const meCallsWhenAuthed = harness.getMeCallCount();
    harness.emitSessionUpdated();
    await new Promise((r) => setTimeout(r, 20));
    expect(harness.getMeCallCount()).toBe(meCallsWhenAuthed);

    wrapper.unmount();
  });

  it('attaches pasted and dropped image/file objects with preview-before-send', async () => {
    const harness = createHarness();
    const wrapper = mount(QuickCaptureApp, {
      props: {
        hostBridge: harness.hostBridge,
        customFetch: harness.fakeFetch,
        customCreateWebSocket: harness.createSocket,
      },
    });

    await waitUntil(() => wrapper.find('[data-testid="qc-input"]').exists());
    const overlay = wrapper.get('[data-testid="quick-capture-overlay"]');

    const pastedBytes = Uint8Array.from(atob(TINY_PNG_BASE64), (c) => c.charCodeAt(0));
    const pastedFile = new File([pastedBytes], 'pasted.png', { type: 'image/png' });
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        items: [{ kind: 'file', getAsFile: () => pastedFile }],
        files: [pastedFile],
      },
    });
    overlay.element.dispatchEvent(pasteEvent);

    const droppedFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { files: [droppedFile] },
    });
    overlay.element.dispatchEvent(dropEvent);

    await waitUntil(
      () => wrapper.findAll('[data-testid="pending-attachment-item"]').length === 2,
    );
    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(harness.uploadCalls).toHaveLength(0);

    wrapper.unmount();
  });

  it('resets suppressBlurHide sync state on hide and re-syncs on window focus when still active', async () => {
    const harness = createHarness({
      clipboardResult: { ok: false, reason: 'empty' },
    });
    const wrapper = mount(QuickCaptureApp, {
      props: {
        hostBridge: harness.hostBridge,
        customFetch: harness.fakeFetch,
        customCreateWebSocket: harness.createSocket,
      },
    });

    await waitUntil(() => wrapper.find('[data-testid="qc-clipboard-btn"]').exists());

    // Trigger inline error so suppressBlurHide becomes true
    await wrapper.get('[data-testid="qc-clipboard-btn"]').trigger('click');
    await waitUntil(() => wrapper.find('[data-testid="qc-inline-error"]').exists());
    expect(harness.interactionStates.at(-1)).toEqual({ suppressBlurHide: true });

    // Hide while inline error is still visible: must NOT re-send true on hide
    const countBeforeHide = harness.interactionStates.length;
    harness.emitHidden();
    await new Promise((r) => setTimeout(r, 20));
    expect(harness.interactionStates.length).toBe(countBeforeHide);

    // Focusing again while inline error is still visible must force re-sync true
    window.dispatchEvent(new Event('focus'));
    await waitUntil(() => harness.interactionStates.length === countBeforeHide + 1);
    expect(harness.interactionStates.at(-1)).toEqual({ suppressBlurHide: true });

    wrapper.unmount();
  });
});

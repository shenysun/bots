import { describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import { DESKTOP_CAPTURE_MAX_BYTES } from '@bots/protocol';
import { DESKTOP_IPC_CHANNELS } from '../src/shared/ipc.js';
import { registerDesktopIpcHandlers } from '../src/main/ipc-handlers.js';
import {
  captureCursorDisplayScreen,
  readClipboardImage,
  type DesktopNativeImageLike,
} from '../src/main/capture.js';
import type { DesktopCredentialStore } from '../src/main/credential-store.js';

const TRUSTED_FILE_URL =
  'file:///Applications/Bots.app/Contents/Resources/app.asar/dist/renderer/index.html';
const QUICK_CAPTURE_URL = `${TRUSTED_FILE_URL}#quick-capture`;

type HandlerFn = (
  event: IpcMainInvokeEvent,
  ...args: unknown[]
) => Promise<unknown>;

function createFakeIpcMain() {
  const handlers = new Map<string, HandlerFn>();
  return {
    handlers,
    ipcMain: {
      handle(channel: string, listener: HandlerFn) {
        handlers.set(channel, listener);
      },
      removeHandler(channel: string) {
        handlers.delete(channel);
      },
    },
    invoke(channel: string, event: IpcMainInvokeEvent, ...args: unknown[]) {
      const handler = handlers.get(channel);
      if (!handler) {
        throw new Error(`No handler registered for ${channel}`);
      }
      return handler(event, ...args);
    },
  };
}

function createEvent(options: {
  id: number;
  url?: string;
  isSubFrame?: boolean;
  isDestroyed?: boolean;
}): IpcMainInvokeEvent {
  const url = options.url ?? TRUSTED_FILE_URL;
  const mainFrame = { url };
  const senderFrame = options.isSubFrame ? { url } : mainFrame;
  return {
    sender: {
      id: options.id,
      mainFrame,
      getURL: () => url,
      isDestroyed: () => options.isDestroyed ?? false,
    },
    senderFrame,
  } as unknown as IpcMainInvokeEvent;
}

function createFakeCredentialStore(
  initialHostMode: 'desktop_host' | 'remote_only' = 'desktop_host',
): DesktopCredentialStore {
  let hostMode = initialHostMode;
  return {
    getOrCreateMachineId: vi.fn().mockResolvedValue('machine-1'),
    isEncryptionAvailable: vi.fn().mockReturnValue(true),
    getHostMode: vi.fn().mockImplementation(async () => hostMode),
    setHostMode: vi.fn().mockImplementation(async (next: 'desktop_host' | 'remote_only') => {
      hostMode = next;
    }),
    getSessionToken: vi.fn().mockResolvedValue('tok-1'),
    setSessionToken: vi.fn().mockResolvedValue(undefined),
    clearSessionToken: vi.fn().mockResolvedValue(undefined),
  } as unknown as DesktopCredentialStore;
}

function createFakeImage(options: {
  empty?: boolean;
  width?: number;
  height?: number;
  bytes?: number;
  onResize?: (size: { width?: number; height?: number }) => DesktopNativeImageLike;
}): DesktopNativeImageLike {
  const width = options.width ?? 100;
  const height = options.height ?? 50;
  const pngBuffer = Buffer.alloc(options.bytes ?? 16, 1);
  return {
    isEmpty: () => options.empty ?? false,
    getSize: () => ({ width, height }),
    toPNG: () => pngBuffer,
    resize: (size) =>
      options.onResize
        ? options.onResize(size)
        : createFakeImage({
            width: size.width ?? width,
            height: size.height ?? height,
            bytes: Math.max(1, Math.floor((options.bytes ?? 16) / 4)),
          }),
  };
}

describe('Quick Capture IPC trust boundary', () => {
  it('registers all required Quick Capture IPC channels', () => {
    expect(DESKTOP_IPC_CHANNELS.HIDE_QUICK_CAPTURE).toBe(
      'bots:desktop:hide-quick-capture',
    );
    expect(DESKTOP_IPC_CHANNELS.OPEN_MAIN_WINDOW).toBe(
      'bots:desktop:open-main-window',
    );
    expect(DESKTOP_IPC_CHANNELS.READ_CLIPBOARD_IMAGE).toBe(
      'bots:desktop:read-clipboard-image',
    );
    expect(DESKTOP_IPC_CHANNELS.CAPTURE_SCREEN).toBe(
      'bots:desktop:capture-screen',
    );
    expect(DESKTOP_IPC_CHANNELS.SET_QUICK_CAPTURE_INTERACTION_STATE).toBe(
      'bots:desktop:set-quick-capture-interaction-state',
    );
    expect(DESKTOP_IPC_CHANNELS.QUICK_CAPTURE_HIDDEN).toBe(
      'bots:desktop:quick-capture-hidden',
    );
    expect(DESKTOP_IPC_CHANNELS.SESSION_UPDATED).toBe(
      'bots:desktop:session-updated',
    );
    expect(DESKTOP_IPC_CHANNELS.SET_HOST_MODE).toBe(
      'bots:desktop:set-host-mode',
    );
    expect(DESKTOP_IPC_CHANNELS.HOST_MODE_UPDATED).toBe(
      'bots:desktop:host-mode-updated',
    );
  });

  it('consumes pendingNavigateSessionId only for main window webContents.id', async () => {
    const fake = createFakeIpcMain();
    const consumePendingNavigateSessionId = vi
      .fn<() => string | null>()
      .mockReturnValue('session-123');

    registerDesktopIpcHandlers({
      ipcMain: fake.ipcMain,
      credentialStore: createFakeCredentialStore(),
      endpoints: {
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
      },
      appVersion: '0.1.0',
      trustedRendererFileUrl: TRUSTED_FILE_URL,
      getMainWindowWebContentsId: () => 10,
      getQuickCaptureWebContentsId: () => 20,
      consumePendingNavigateSessionId,
    });

    const qcInfo = (await fake.invoke(
      DESKTOP_IPC_CHANNELS.GET_RUNTIME_INFO,
      createEvent({ id: 20, url: QUICK_CAPTURE_URL }),
    )) as { pendingNavigateSessionId?: string | null };
    expect(qcInfo.pendingNavigateSessionId).toBeNull();
    expect(consumePendingNavigateSessionId).not.toHaveBeenCalled();

    const mainInfo = (await fake.invoke(
      DESKTOP_IPC_CHANNELS.GET_RUNTIME_INFO,
      createEvent({ id: 10 }),
    )) as { pendingNavigateSessionId?: string | null };
    expect(mainInfo.pendingNavigateSessionId).toBe('session-123');
    expect(consumePendingNavigateSessionId).toHaveBeenCalledTimes(1);
  });

  it('does not consume pendingNavigateSessionId when main window resolver returns null', async () => {
    const fake = createFakeIpcMain();
    const consumePendingNavigateSessionId = vi.fn().mockReturnValue('s-1');

    registerDesktopIpcHandlers({
      ipcMain: fake.ipcMain,
      credentialStore: createFakeCredentialStore(),
      endpoints: {
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
      },
      appVersion: '0.1.0',
      trustedRendererFileUrl: TRUSTED_FILE_URL,
      getMainWindowWebContentsId: () => null,
      consumePendingNavigateSessionId,
    });

    const info = (await fake.invoke(
      DESKTOP_IPC_CHANNELS.GET_RUNTIME_INFO,
      createEvent({ id: 20, url: QUICK_CAPTURE_URL }),
    )) as { pendingNavigateSessionId?: string | null };
    expect(info.pendingNavigateSessionId).toBeNull();
    expect(consumePendingNavigateSessionId).not.toHaveBeenCalled();
  });

  it('strictly binds Quick Capture handlers to quickCapture webContents.id', async () => {
    const fake = createFakeIpcMain();
    const hideQuickCapture = vi.fn();
    const readClipboardImageHandler = vi
      .fn()
      .mockResolvedValue({ ok: false, reason: 'empty' });
    const captureScreenHandler = vi
      .fn()
      .mockResolvedValue({ ok: false, reason: 'permission-denied' });
    const setQuickCaptureInteractionState = vi.fn();

    registerDesktopIpcHandlers({
      ipcMain: fake.ipcMain,
      credentialStore: createFakeCredentialStore(),
      endpoints: {
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
      },
      appVersion: '0.1.0',
      trustedRendererFileUrl: TRUSTED_FILE_URL,
      getMainWindowWebContentsId: () => 10,
      getQuickCaptureWebContentsId: () => 20,
      hideQuickCapture,
      readClipboardImage: readClipboardImageHandler,
      captureScreen: captureScreenHandler,
      setQuickCaptureInteractionState,
    });

    const qcChannels: Array<[string, unknown[]]> = [
      [DESKTOP_IPC_CHANNELS.HIDE_QUICK_CAPTURE, []],
      [DESKTOP_IPC_CHANNELS.READ_CLIPBOARD_IMAGE, []],
      [DESKTOP_IPC_CHANNELS.CAPTURE_SCREEN, []],
      [
        DESKTOP_IPC_CHANNELS.SET_QUICK_CAPTURE_INTERACTION_STATE,
        [{ suppressBlurHide: true }],
      ],
    ];

    const rejectedEvents = [
      createEvent({ id: 10, url: TRUSTED_FILE_URL }), // main window
      createEvent({ id: 99, url: TRUSTED_FILE_URL }), // other trusted window
      createEvent({ id: 20, url: QUICK_CAPTURE_URL, isSubFrame: true }), // sub-frame
      createEvent({ id: 20, url: QUICK_CAPTURE_URL, isDestroyed: true }), // destroyed
      createEvent({ id: 20, url: 'https://evil.example.com/' }), // untrusted origin
    ];

    for (const [channel, args] of qcChannels) {
      for (const badEvent of rejectedEvents) {
        await expect(fake.invoke(channel, badEvent, ...args)).rejects.toThrow();
      }
    }

    const validEvent = createEvent({ id: 20, url: QUICK_CAPTURE_URL });
    await fake.invoke(DESKTOP_IPC_CHANNELS.HIDE_QUICK_CAPTURE, validEvent);
    expect(hideQuickCapture).toHaveBeenCalledTimes(1);

    await expect(
      fake.invoke(DESKTOP_IPC_CHANNELS.READ_CLIPBOARD_IMAGE, validEvent),
    ).resolves.toEqual({ ok: false, reason: 'empty' });
    await expect(
      fake.invoke(DESKTOP_IPC_CHANNELS.CAPTURE_SCREEN, validEvent),
    ).resolves.toEqual({ ok: false, reason: 'permission-denied' });

    await fake.invoke(
      DESKTOP_IPC_CHANNELS.SET_QUICK_CAPTURE_INTERACTION_STATE,
      validEvent,
      { suppressBlurHide: true },
    );
    expect(setQuickCaptureInteractionState).toHaveBeenCalledWith({
      suppressBlurHide: true,
    });

    await expect(
      fake.invoke(
        DESKTOP_IPC_CHANNELS.SET_QUICK_CAPTURE_INTERACTION_STATE,
        validEvent,
        { suppressBlurHide: 'nope' },
      ),
    ).rejects.toThrow();
  });

  it('rejects Quick Capture handlers when getQuickCaptureWebContentsId is missing', async () => {
    const fake = createFakeIpcMain();
    registerDesktopIpcHandlers({
      ipcMain: fake.ipcMain,
      credentialStore: createFakeCredentialStore(),
      endpoints: {
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
      },
      appVersion: '0.1.0',
      trustedRendererFileUrl: TRUSTED_FILE_URL,
    });

    await expect(
      fake.invoke(
        DESKTOP_IPC_CHANNELS.READ_CLIPBOARD_IMAGE,
        createEvent({ id: 20, url: QUICK_CAPTURE_URL }),
      ),
    ).rejects.toThrow();
  });

  it('forwards no sessionId argument to openMainWindow and removes all handlers on dispose', async () => {
    const fake = createFakeIpcMain();
    const openMainWindow = vi.fn();

    const dispose = registerDesktopIpcHandlers({
      ipcMain: fake.ipcMain,
      credentialStore: createFakeCredentialStore(),
      endpoints: {
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
      },
      appVersion: '0.1.0',
      trustedRendererFileUrl: TRUSTED_FILE_URL,
      openMainWindow,
    });

    await fake.invoke(
      DESKTOP_IPC_CHANNELS.OPEN_MAIN_WINDOW,
      createEvent({ id: 20, url: QUICK_CAPTURE_URL }),
      'injected-session-id',
    );
    expect(openMainWindow).toHaveBeenCalledTimes(1);
    expect(openMainWindow).toHaveBeenCalledWith();

    dispose();
    expect(fake.handlers.size).toBe(0);
  });

  it('returns persisted hostMode from GET_RUNTIME_INFO', async () => {
    const fake = createFakeIpcMain();
    const credentialStore = createFakeCredentialStore('remote_only');

    registerDesktopIpcHandlers({
      ipcMain: fake.ipcMain,
      credentialStore,
      endpoints: {
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
      },
      appVersion: '0.1.0',
      trustedRendererFileUrl: TRUSTED_FILE_URL,
      getMainWindowWebContentsId: () => 10,
    });

    const info = (await fake.invoke(
      DESKTOP_IPC_CHANNELS.GET_RUNTIME_INFO,
      createEvent({ id: 10 }),
    )) as { hostMode?: string };
    expect(info.hostMode).toBe('remote_only');
  });

  it('strictly binds SET_HOST_MODE to main window webContents.id, validates payloads, and awaits durable persistence', async () => {
    const fake = createFakeIpcMain();
    let resolvePersist: (() => void) | null = null;
    const setHostMode = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePersist = resolve;
        }),
    );
    const credentialStore = {
      ...createFakeCredentialStore(),
      setHostMode,
    } as unknown as DesktopCredentialStore;

    const dispose = registerDesktopIpcHandlers({
      ipcMain: fake.ipcMain,
      credentialStore,
      endpoints: {
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
      },
      appVersion: '0.1.0',
      trustedRendererFileUrl: TRUSTED_FILE_URL,
      getMainWindowWebContentsId: () => 10,
      getQuickCaptureWebContentsId: () => 20,
    });

    const rejectedEvents = [
      createEvent({ id: 20, url: QUICK_CAPTURE_URL }), // Quick Capture window
      createEvent({ id: 99, url: TRUSTED_FILE_URL }), // other trusted window
      createEvent({ id: 10, url: TRUSTED_FILE_URL, isSubFrame: true }), // sub-frame
      createEvent({ id: 10, url: TRUSTED_FILE_URL, isDestroyed: true }), // destroyed
      createEvent({ id: 10, url: 'https://evil.example.com/' }), // untrusted origin
    ];

    for (const badEvent of rejectedEvents) {
      await expect(
        fake.invoke(DESKTOP_IPC_CHANNELS.SET_HOST_MODE, badEvent, {
          hostMode: 'remote_only',
        }),
      ).rejects.toThrow();
    }

    const validMainEvent = createEvent({ id: 10, url: TRUSTED_FILE_URL });
    const invalidPayloads: unknown[] = [
      null,
      undefined,
      'remote_only',
      {},
      { hostMode: 'cloud_only' },
      { hostMode: 'remote_only', extra: true },
    ];

    for (const payload of invalidPayloads) {
      await expect(
        fake.invoke(
          DESKTOP_IPC_CHANNELS.SET_HOST_MODE,
          validMainEvent,
          payload,
        ),
      ).rejects.toThrow();
    }
    expect(setHostMode).not.toHaveBeenCalled();

    let settled = false;
    const pending = fake
      .invoke(DESKTOP_IPC_CHANNELS.SET_HOST_MODE, validMainEvent, {
        hostMode: 'remote_only',
      })
      .then((result) => {
        settled = true;
        return result;
      });

    await Promise.resolve();
    expect(setHostMode).toHaveBeenCalledTimes(1);
    expect(setHostMode).toHaveBeenCalledWith('remote_only');
    expect(settled).toBe(false);

    resolvePersist!();
    await expect(pending).resolves.toBe('remote_only');
    expect(settled).toBe(true);

    dispose();
    expect(fake.handlers.has(DESKTOP_IPC_CHANNELS.SET_HOST_MODE)).toBe(false);
  });

  it('rejects SET_HOST_MODE when getMainWindowWebContentsId is missing or returns null', async () => {
    const fakeMissing = createFakeIpcMain();
    registerDesktopIpcHandlers({
      ipcMain: fakeMissing.ipcMain,
      credentialStore: createFakeCredentialStore(),
      endpoints: {
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
      },
      appVersion: '0.1.0',
      trustedRendererFileUrl: TRUSTED_FILE_URL,
    });

    await expect(
      fakeMissing.invoke(
        DESKTOP_IPC_CHANNELS.SET_HOST_MODE,
        createEvent({ id: 10 }),
        { hostMode: 'remote_only' },
      ),
    ).rejects.toThrow();

    const fakeNull = createFakeIpcMain();
    registerDesktopIpcHandlers({
      ipcMain: fakeNull.ipcMain,
      credentialStore: createFakeCredentialStore(),
      endpoints: {
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
      },
      appVersion: '0.1.0',
      trustedRendererFileUrl: TRUSTED_FILE_URL,
      getMainWindowWebContentsId: () => null,
    });

    await expect(
      fakeNull.invoke(
        DESKTOP_IPC_CHANNELS.SET_HOST_MODE,
        createEvent({ id: 10 }),
        { hostMode: 'remote_only' },
      ),
    ).rejects.toThrow();
  });
});

describe('readClipboardImage', () => {
  it('returns empty for an empty clipboard image', () => {
    expect(
      readClipboardImage({
        readImage: () => createFakeImage({ empty: true }),
      }),
    ).toEqual({ ok: false, reason: 'empty' });
  });

  it('returns PNG metadata for a valid image', () => {
    const img = createFakeImage({ width: 64, height: 32, bytes: 12 });
    const result = readClipboardImage({ readImage: () => img });
    expect(result).toEqual({
      ok: true,
      dataBase64: Buffer.alloc(12, 1).toString('base64'),
      mimeType: 'image/png',
      byteLength: 12,
      width: 64,
      height: 32,
    });
  });

  it('returns too-large when encoded PNG exceeds maxBytes', () => {
    expect(
      readClipboardImage(
        {
          readImage: () =>
            createFakeImage({ bytes: DESKTOP_CAPTURE_MAX_BYTES + 1 }),
        },
        DESKTOP_CAPTURE_MAX_BYTES,
      ),
    ).toEqual({ ok: false, reason: 'too-large' });
  });

  it('returns unavailable when clipboard throws', () => {
    expect(
      readClipboardImage({
        readImage: () => {
          throw new Error('boom');
        },
      }),
    ).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('captureCursorDisplayScreen', () => {
  const display = {
    id: 42,
    size: { width: 1280, height: 720 },
    scaleFactor: 2,
  };

  function makeDeps(options: {
    status: 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';
    sources?: Array<{
      id: string;
      display_id: string;
      thumbnail: DesktopNativeImageLike;
    }>;
    getSourcesError?: Error;
    maxBytes?: number;
  }) {
    const getSources = options.getSourcesError
      ? vi.fn().mockRejectedValue(options.getSourcesError)
      : vi.fn().mockResolvedValue(
          options.sources ?? [
            {
              id: 'screen:1:0',
              display_id: '999',
              thumbnail: createFakeImage({ width: 2560, height: 1440 }),
            },
            {
              id: 'screen:2:0',
              display_id: '42',
              thumbnail: createFakeImage({
                width: 2560,
                height: 1440,
                bytes: 24,
              }),
            },
          ],
        );
    return {
      getSources,
      deps: {
        screen: {
          getCursorScreenPoint: vi.fn().mockReturnValue({ x: 100, y: 200 }),
          getDisplayNearestPoint: vi.fn().mockReturnValue(display),
        },
        desktopCapturer: { getSources },
        systemPreferences: {
          getMediaAccessStatus: vi.fn().mockReturnValue(options.status),
        },
        maxBytes: options.maxBytes,
      },
    };
  }

  it('denies immediately for denied and restricted statuses', async () => {
    for (const status of ['denied', 'restricted'] as const) {
      const { deps, getSources } = makeDeps({ status });
      await expect(captureCursorDisplayScreen(deps)).resolves.toEqual({
        ok: false,
        reason: 'permission-denied',
      });
      expect(getSources).not.toHaveBeenCalled();
    }
  });

  it('captures matching cursor display for granted and unknown statuses', async () => {
    for (const status of ['granted', 'unknown'] as const) {
      const { deps, getSources } = makeDeps({ status });
      const result = await captureCursorDisplayScreen(deps);
      expect(getSources).toHaveBeenCalledWith({
        types: ['screen'],
        thumbnailSize: { width: 2560, height: 1440 },
      });
      expect(result).toEqual({
        ok: true,
        dataBase64: Buffer.alloc(24, 1).toString('base64'),
        mimeType: 'image/png',
        byteLength: 24,
        width: 2560,
        height: 1440,
        displayId: '42',
      });
    }
  });

  it('treats not-determined empty thumbnail or rejection as permission-denied', async () => {
    const emptyCase = makeDeps({
      status: 'not-determined',
      sources: [
        {
          id: 'screen:2:0',
          display_id: '42',
          thumbnail: createFakeImage({ empty: true }),
        },
      ],
    });
    await expect(captureCursorDisplayScreen(emptyCase.deps)).resolves.toEqual({
      ok: false,
      reason: 'permission-denied',
    });

    const errCase = makeDeps({
      status: 'not-determined',
      getSourcesError: new Error('not allowed'),
    });
    await expect(captureCursorDisplayScreen(errCase.deps)).resolves.toEqual({
      ok: false,
      reason: 'permission-denied',
    });
  });

  it('returns unavailable when no source display_id matches cursor display', async () => {
    const { deps } = makeDeps({
      status: 'granted',
      sources: [
        {
          id: 'screen:1:0',
          display_id: '999',
          thumbnail: createFakeImage({ width: 100, height: 100 }),
        },
      ],
    });
    await expect(captureCursorDisplayScreen(deps)).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('resizes oversized thumbnails to fit maxBytes and returns too-large if still oversized', async () => {
    const resizeable = createFakeImage({
      width: 2000,
      height: 1000,
      bytes: 200,
      onResize: ({ width, height }) =>
        createFakeImage({
          width: width ?? 1000,
          height: height ?? 500,
          bytes: 80,
        }),
    });
    const okCase = makeDeps({
      status: 'granted',
      maxBytes: 100,
      sources: [{ id: 's1', display_id: '42', thumbnail: resizeable }],
    });
    const okResult = await captureCursorDisplayScreen(okCase.deps);
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(okResult.byteLength).toBe(80);
      expect(okResult.width).toBeLessThan(2000);
    }

    const makeStubborn = (w: number, h: number): DesktopNativeImageLike =>
      createFakeImage({
        width: w,
        height: h,
        bytes: 200,
        onResize: ({ width, height }) =>
          makeStubborn(width ?? Math.floor(w / 2), height ?? Math.floor(h / 2)),
      });
    const stubborn = makeStubborn(2000, 1000);
    const tooLargeCase = makeDeps({
      status: 'granted',
      maxBytes: 100,
      sources: [{ id: 's1', display_id: '42', thumbnail: stubborn }],
    });
    await expect(
      captureCursorDisplayScreen(tooLargeCase.deps),
    ).resolves.toEqual({ ok: false, reason: 'too-large' });
  });
});

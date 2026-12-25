import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it } from 'vitest';
import { DesktopCredentialStore } from '../src/main/credential-store.js';
import {
  BROWSER_WINDOW_SECURITY_PREFERENCES,
  resolveDesktopServerEndpoints,
} from '../src/main/desktop-config.js';
import {
  isTrustedRendererUrl,
  registerDesktopIpcHandlers,
} from '../src/main/ipc-handlers.js';
import { createTrayIconPngBuffer } from '../src/main/tray-icon.js';
import { DESKTOP_IPC_CHANNELS } from '../src/shared/ipc.js';

describe('Desktop Security, Config & Tray Icon Contracts', () => {
  it('enforces sandboxed context-isolated BrowserWindow webPreferences', () => {
    expect(BROWSER_WINDOW_SECURITY_PREFERENCES).toEqual({
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
    });
  });

  it('resolves HTTP/HTTPS server URLs to matching WS/WSS endpoints', () => {
    expect(resolveDesktopServerEndpoints({})).toEqual({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverWsUrl: 'ws://127.0.0.1:3000/ws',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
    });

    expect(
      resolveDesktopServerEndpoints({
        BOTS_SERVER_URL: 'https://bots.example.com/',
      }),
    ).toEqual({
      serverBaseUrl: 'https://bots.example.com',
      serverWsUrl: 'wss://bots.example.com/ws',
      serverMachineWsUrl: 'wss://bots.example.com/ws/machine',
    });
  });

  it('generates valid PNG buffers with PNG signature and IHDR dimensions for system tray icons', () => {
    const png16 = createTrayIconPngBuffer(16);
    const png32 = createTrayIconPngBuffer(32);

    // PNG 8-byte signature: 89 50 4E 47 0D 0A 1A 0A
    expect(png16.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(png16.readUInt32BE(16)).toBe(16);
    expect(png16.readUInt32BE(20)).toBe(16);

    expect(png32.readUInt32BE(16)).toBe(32);
    expect(png32.readUInt32BE(20)).toBe(32);
  });

  it('validates IPC sender origins and rejects arbitrary local files, sub-frames, or malformed tokens', async () => {
    const trustedFileUrl = 'file:///Users/app/dist/renderer/index.html';

    expect(isTrustedRendererUrl(trustedFileUrl, trustedFileUrl, null)).toBe(
      true,
    );
    expect(
      isTrustedRendererUrl(
        'file:///Users/victim/Downloads/untrusted.html',
        trustedFileUrl,
        null,
      ),
    ).toBe(false);
    expect(
      isTrustedRendererUrl(
        'http://localhost:5174/index.html',
        trustedFileUrl,
        'http://localhost:5174',
      ),
    ).toBe(true);
    expect(
      isTrustedRendererUrl(
        'https://evil.example.com/phish',
        trustedFileUrl,
        'http://localhost:5174',
      ),
    ).toBe(false);

    const storageDir = await mkdtemp(join(tmpdir(), 'bots-ipc-test-'));
    try {
      const credentialStore = new DesktopCredentialStore({
        storageDir,
        safeStorage: {
          isEncryptionAvailable: () => true,
          encryptString: (plain) => Buffer.from(plain, 'utf8'),
          decryptString: (buf) => buf.toString('utf8'),
        },
      });

      const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>();
      const dispose = registerDesktopIpcHandlers({
        ipcMain: {
          handle: (channel, listener) => {
            handlers.set(channel, listener);
          },
          removeHandler: (channel) => {
            handlers.delete(channel);
          },
        },
        credentialStore,
        endpoints: {
          serverBaseUrl: 'http://127.0.0.1:3000',
          serverWsUrl: 'ws://127.0.0.1:3000/ws',
          serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
        },
        appVersion: '0.1.0',
        trustedRendererFileUrl: trustedFileUrl,
      });

      const mainFrame = { url: trustedFileUrl };
      const trustedEvent = {
        senderFrame: mainFrame,
        sender: { mainFrame, getURL: () => trustedFileUrl },
      } as unknown as IpcMainInvokeEvent;

      const subFrameEvent = {
        senderFrame: { url: trustedFileUrl },
        sender: { mainFrame, getURL: () => trustedFileUrl },
      } as unknown as IpcMainInvokeEvent;

      const untrustedFileEvent = {
        senderFrame: { url: 'file:///tmp/evil.html' },
        sender: { getURL: () => 'file:///tmp/evil.html' },
      } as unknown as IpcMainInvokeEvent;

      const getInfo = handlers.get(DESKTOP_IPC_CHANNELS.GET_RUNTIME_INFO)!;
      const setToken = handlers.get(DESKTOP_IPC_CHANNELS.SET_SESSION_TOKEN)!;

      await expect(getInfo(untrustedFileEvent)).rejects.toThrow(/Untrusted IPC sender/);
      await expect(getInfo(subFrameEvent)).rejects.toThrow(/Untrusted IPC sub-frame sender/);
      await expect(setToken(trustedEvent, 12345)).rejects.toThrow(/Invalid session token/);

      const info = await getInfo(trustedEvent);
      expect(info).toMatchObject({
        appVersion: '0.1.0',
        hostMode: 'desktop_host',
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
        credentialEncryptionAvailable: true,
      });

      dispose();
      expect(handlers.size).toBe(0);
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });
});

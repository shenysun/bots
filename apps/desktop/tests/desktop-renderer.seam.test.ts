// @vitest-environment happy-dom
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WS_READY_STATE,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '@bots/client-core';
import type {
  DesktopHostMode,
  UserDto,
  WsFrame,
  WsReqFrame,
} from '@bots/protocol';
import { DesktopCredentialStore } from '../src/main/credential-store.js';
import App from '../src/renderer/App.vue';
import type { DesktopHostBridge } from '../src/shared/ipc.js';

const DEV_USER: UserDto = {
  id: 'user-desktop-1',
  email: 'dev@bots.local',
  displayName: 'Desktop Explorer',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const DEFAULT_BOT = {
  id: 'bot-prime',
  userId: DEV_USER.id,
  name: 'Prime',
  description: 'Personal main Bot',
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
  description: 'Ops specialist',
  isDefault: false,
};

class InMemoryDesktopWs implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(private readonly onReq: (socket: InMemoryDesktopWs, frame: WsReqFrame) => void) {
    queueMicrotask(() => {
      if (this.readyState === WS_READY_STATE.CLOSED) return;
      this.readyState = WS_READY_STATE.OPEN;
      this.onopen?.({});
      this.deliver({
        type: 'event',
        event: 'connection.ready',
        payload: { user: DEV_USER, connectionId: 'conn-desktop' },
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

async function flushUi(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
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
  throw new Error('Timed out waiting for desktop UI condition');
}

describe('Desktop Renderer + Preload Bridge + SafeStorage Credential Store Seam', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const d of tempDirs) {
      await rm(d, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it('mounts @bots/ui BotsWorkspace, persists Bearer token via safeStorage on login, auto-restores across restart, and wipes token on logout', async () => {
    const storageDir = await mkdtemp(join(tmpdir(), 'bots-desktop-seam-'));
    tempDirs.push(storageDir);

    const credentialStore = new DesktopCredentialStore({
      storageDir,
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) =>
          Buffer.from(`sealed:${Buffer.from(plain, 'utf8').toString('base64')}`),
        decryptString: (buf) => {
          const text = buf.toString('utf8');
          return Buffer.from(text.replace(/^sealed:/, ''), 'base64').toString('utf8');
        },
      },
    });

    const machineId = await credentialStore.getOrCreateMachineId();

    let activeServerToken: string | null = null;
    const storedMessages: Array<{
      id: string;
      role: 'user' | 'assistant';
      content: string;
      toolCalls: [];
      createdAt: string;
    }> = [];

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      const headers = new Headers(init?.headers);
      const auth = headers.get('authorization');
      const isAuthed =
        activeServerToken !== null && auth === `Bearer ${activeServerToken}`;

      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });

      switch (path) {
        case '/healthz':
          return json(200, {
            ok: true,
            service: 'bots-server',
            devLoginEnabled: true,
          });
        case '/api/auth/dev-login':
          activeServerToken = 'desktop-bearer-token-001';
          return json(200, {
            user: DEV_USER,
            sessionToken: activeServerToken,
          });
        case '/api/auth/me':
          return isAuthed
            ? json(200, { user: DEV_USER })
            : json(401, {
                error: { code: 'UNAUTHORIZED', message: 'Not signed in' },
              });
        case '/api/auth/ws-ticket':
          return isAuthed
            ? json(200, {
                ticket: 'ws-ticket-desktop',
                expiresAt: '2026-01-01T00:01:00.000Z',
                purpose: 'client',
              })
            : json(401, {
                error: { code: 'UNAUTHORIZED', message: 'Not signed in' },
              });
        case '/api/auth/logout':
          if (isAuthed) {
            activeServerToken = null;
          }
          return json(200, { ok: true });
        default:
          return json(404, {
            error: { code: 'NOT_FOUND', message: 'Not found' },
          });
      }
    };

    const createSocket = (): WebSocketLike =>
      new InMemoryDesktopWs((socket, frame) => {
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
            socket.deliver({
              type: 'res',
              id: frame.id,
              ok: true,
              data: { groups: [] },
            });
            break;
          case 'machines.list':
            socket.deliver({
              type: 'res',
              id: frame.id,
              ok: true,
              data: { machines: [] },
            });
            break;
          case 'chat.messages.list': {
            const listParams = frame.params as { sessionId: string };
            socket.deliver({
              type: 'res',
              id: frame.id,
              ok: true,
              data: {
                sessionId: listParams.sessionId,
                messages:
                  listParams.sessionId === OPS_BOT.id
                    ? [
                        {
                          id: 'm-ops-1',
                          role: 'assistant' as const,
                          content: 'Ops Bot awaiting approval here',
                          toolCalls: [] as [],
                          createdAt: '2026-01-01T00:00:03.000Z',
                        },
                      ]
                    : [...storedMessages],
              },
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
          case 'chat.send': {
            const params = frame.params as {
              sessionId: string;
              content: string;
            };
            const userMsg = {
              id: 'm-user-1',
              role: 'user' as const,
              content: params.content,
              toolCalls: [] as [],
              createdAt: '2026-01-01T00:00:01.000Z',
            };
            const assistantMsg = {
              id: 'm-assistant-1',
              role: 'assistant' as const,
              content: 'Hello from cloud brain into Desktop thin shell!',
              toolCalls: [] as [],
              createdAt: '2026-01-01T00:00:02.000Z',
            };
            socket.deliver({
              type: 'event',
              event: 'chat.run.started',
              seq: 1,
              payload: {
                runId: 'run-1',
                sessionId: params.sessionId,
                botId: DEFAULT_BOT.id,
                userMessage: userMsg,
              },
            });
            socket.deliver({
              type: 'res',
              id: frame.id,
              ok: true,
              data: {
                runId: 'run-1',
                sessionId: params.sessionId,
                deduplicated: false,
              },
            });
            socket.deliver({
              type: 'event',
              event: 'chat.text.delta',
              seq: 2,
              payload: {
                runId: 'run-1',
                sessionId: params.sessionId,
                delta: assistantMsg.content,
              },
            });
            storedMessages.push(userMsg, assistantMsg);
            socket.deliver({
              type: 'event',
              event: 'chat.run.completed',
              seq: 3,
              payload: {
                runId: 'run-1',
                sessionId: params.sessionId,
                message: assistantMsg,
              },
            });
            break;
          }
        }
      });

    const navigateListeners = new Set<(sessionId: string) => void>();
    const hostBridge: DesktopHostBridge = {
      getRuntimeInfo: async () => ({
        machineId: await credentialStore.getOrCreateMachineId(),
        hostMode: await credentialStore.getHostMode(),
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.1.0',
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
        credentialEncryptionAvailable: credentialStore.isEncryptionAvailable(),
      }),
      getSessionToken: () => credentialStore.getSessionToken(),
      setSessionToken: (token) => credentialStore.setSessionToken(token),
      clearSessionToken: () => credentialStore.clearSessionToken(),
      setHostMode: async (mode) => {
        await credentialStore.setHostMode(mode);
        return mode;
      },
      hideQuickCapture: async () => undefined,
      openMainWindow: async () => undefined,
      readClipboardImage: async () => ({ ok: false, reason: 'empty' }),
      captureScreen: async () => ({ ok: false, reason: 'unavailable' }),
      setQuickCaptureInteractionState: async () => undefined,
      onHostModeUpdated: (listener) =>
        credentialStore.onHostModeChange(listener),
      onSessionCleared: (listener) =>
        credentialStore.onTokenChange((token) => {
          if (token === null) {
            listener();
          }
        }),
      onSessionUpdated: (listener) =>
        credentialStore.onTokenChange((token) => {
          if (token !== null) {
            listener();
          }
        }),
      onNavigateSession: (listener) => {
        navigateListeners.add(listener);
        return () => {
          navigateListeners.delete(listener);
        };
      },
      onQuickCaptureHidden: () => () => undefined,
    };

    // 1. First launch: unauthenticated -> Dev Quick Login -> streams chat
    const wrapper1 = mount(App, {
      props: {
        hostBridge,
        customFetch: fakeFetch,
        customCreateWebSocket: createSocket,
      },
    });
    await waitUntil(() => wrapper1.find('[data-testid="dev-login-btn"]').exists());
    const devBtn = wrapper1.get('[data-testid="dev-login-btn"]');
    await devBtn.trigger('click');
    await waitUntil(() => wrapper1.text().includes('Prime'));
    expect(await credentialStore.getSessionToken()).toBe(
      'desktop-bearer-token-001',
    );
    const rawDisk = await readFile(
      join(storageDir, 'desktop-auth-state.json'),
      'utf8',
    );
    expect(rawDisk).not.toContain('desktop-bearer-token-001');

    // Send a chat message inside Desktop renderer
    const textarea = wrapper1.find('textarea');
    await textarea.setValue('Ping desktop');
    await textarea.trigger('keydown', { key: 'Enter', shiftKey: false });
    await flushUi();
    expect(wrapper1.text()).toContain(
      'Hello from cloud brain into Desktop thin shell!',
    );

    wrapper1.unmount();

    // 2. Restart desktop app: automatically restores workspace from encrypted token without AuthView!
    const wrapper2 = mount(App, {
      props: {
        hostBridge,
        customFetch: fakeFetch,
        customCreateWebSocket: createSocket,
      },
    });
    await waitUntil(
      () =>
        wrapper2.text().includes('Prime') &&
        wrapper2.text().includes('Hello from cloud brain into Desktop thin shell!'),
    );

    // 2.2. Main-process IPC navigation switches directly to the awaiting session
    for (const listener of navigateListeners) {
      listener(OPS_BOT.id);
    }
    await waitUntil(() =>
      wrapper2.text().includes('Ops Bot awaiting approval here'),
    );

    // 2.5. External credential invalidation in main process drives renderer back to AuthView
    await credentialStore.clearSessionToken();
    await waitUntil(() => wrapper2.find('[data-testid="dev-login-btn"]').exists());
    expect(wrapper2.text()).not.toContain('Hello from cloud brain into Desktop thin shell!');

    // Re-authenticate from AuthView and then sign out normally
    await wrapper2.get('[data-testid="dev-login-btn"]').trigger('click');
    await waitUntil(() => wrapper2.text().includes('Prime'));

    // 3. Logout wipes token in main process store and revokes server session, preserving machineId
    const signOutBtn = wrapper2.find('[data-testid="logout-btn"]');
    expect(signOutBtn.exists()).toBe(true);
    await signOutBtn.trigger('click');
    await flushUi();

    expect(activeServerToken).toBeNull();
    expect(await credentialStore.getSessionToken()).toBeNull();
    expect(await credentialStore.getOrCreateMachineId()).toBe(machineId);
    wrapper2.unmount();

    // 4. Cold-window boot with pendingNavigateSessionId from getRuntimeInfo() navigates directly to target session
    activeServerToken = 'desktop-bearer-token-001';
    await credentialStore.setSessionToken(activeServerToken);
    let coldPendingSession: string | null = OPS_BOT.id;
    const coldHostBridge: DesktopHostBridge = {
      ...hostBridge,
      getRuntimeInfo: async () => {
        const base = await hostBridge.getRuntimeInfo();
        const pending = coldPendingSession;
        coldPendingSession = null;
        return { ...base, pendingNavigateSessionId: pending };
      },
    };
    const wrapper3 = mount(App, {
      props: {
        hostBridge: coldHostBridge,
        customFetch: fakeFetch,
        customCreateWebSocket: createSocket,
      },
    });
    await waitUntil(() =>
      wrapper3.text().includes('Ops Bot awaiting approval here'),
    );
    wrapper3.unmount();
  });

  it('wires Remote-Only host mode through DesktopHostBridge before sign-in and switches live in Account Settings without signing out', async () => {
    const storageDir = await mkdtemp(join(tmpdir(), 'bots-desktop-mode-seam-'));
    tempDirs.push(storageDir);

    const credentialStore = new DesktopCredentialStore({
      storageDir,
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: (plain) => Buffer.from(plain, 'utf8'),
        decryptString: (buf) => buf.toString('utf8'),
      },
    });

    const events: string[] = [];
    let activeServerToken: string | null = null;
    let releaseDeferredMode: (() => void) | null = null;
    let deferNextSetHostMode = true;
    let failNextSetHostMode: string | null = null;

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      const headers = new Headers(init?.headers);
      const isAuthed =
        activeServerToken !== null &&
        headers.get('authorization') === `Bearer ${activeServerToken}`;
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (path === '/healthz') {
        return json(200, { ok: true, service: 'bots-server', devLoginEnabled: true });
      }
      if (path === '/api/auth/dev-login') {
        events.push('auth:dev-login');
        activeServerToken = 'desktop-mode-token-001';
        return json(200, { user: DEV_USER, sessionToken: activeServerToken });
      }
      if (path === '/api/auth/me') {
        return isAuthed
          ? json(200, { user: DEV_USER })
          : json(401, { error: { code: 'UNAUTHORIZED', message: 'Not signed in' } });
      }
      if (path === '/api/auth/ws-ticket') {
        return isAuthed
          ? json(200, {
              ticket: 'ws-ticket-mode',
              expiresAt: '2026-01-01T00:01:00.000Z',
              purpose: 'client',
            })
          : json(401, { error: { code: 'UNAUTHORIZED', message: 'Not signed in' } });
      }
      return json(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
    };

    const createSocket = (): WebSocketLike =>
      new InMemoryDesktopWs((socket, frame) => {
        if (frame.method === 'bots.list') {
          socket.deliver({ type: 'res', id: frame.id, ok: true, data: { bots: [DEFAULT_BOT] } });
        } else if (frame.method === 'groups.list') {
          socket.deliver({ type: 'res', id: frame.id, ok: true, data: { groups: [] } });
        } else if (frame.method === 'machines.list') {
          socket.deliver({ type: 'res', id: frame.id, ok: true, data: { machines: [] } });
        } else if (frame.method === 'chat.messages.list') {
          const params = frame.params as { sessionId: string };
          socket.deliver({
            type: 'res',
            id: frame.id,
            ok: true,
            data: { sessionId: params.sessionId, messages: [] },
          });
        } else if (frame.method === 'chat.subscribe') {
          const params = frame.params as { sessionId: string };
          socket.deliver({
            type: 'res',
            id: frame.id,
            ok: true,
            data: { mode: 'snapshot', sessionId: params.sessionId, runId: null, status: null },
          });
        }
      });

    const hostBridge: DesktopHostBridge = {
      getRuntimeInfo: async () => ({
        machineId: await credentialStore.getOrCreateMachineId(),
        hostMode: await credentialStore.getHostMode(),
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.1.0',
        serverBaseUrl: 'http://127.0.0.1:3000',
        serverWsUrl: 'ws://127.0.0.1:3000/ws',
        credentialEncryptionAvailable: false,
      }),
      getSessionToken: () => credentialStore.getSessionToken(),
      setSessionToken: (token) => credentialStore.setSessionToken(token),
      clearSessionToken: () => credentialStore.clearSessionToken(),
      setHostMode: async (mode: DesktopHostMode) => {
        events.push(`setHostMode:start:${mode}`);
        if (failNextSetHostMode) {
          const message = failNextSetHostMode;
          failNextSetHostMode = null;
          throw new Error(message);
        }
        if (deferNextSetHostMode) {
          deferNextSetHostMode = false;
          await new Promise<void>((resolve) => {
            releaseDeferredMode = resolve;
          });
        }
        await credentialStore.setHostMode(mode);
        events.push(`setHostMode:done:${mode}`);
        return mode;
      },
      hideQuickCapture: async () => undefined,
      openMainWindow: async () => undefined,
      readClipboardImage: async () => ({ ok: false, reason: 'empty' }),
      captureScreen: async () => ({ ok: false, reason: 'unavailable' }),
      setQuickCaptureInteractionState: async () => undefined,
      onHostModeUpdated: (listener) => credentialStore.onHostModeChange(listener),
      onSessionCleared: (listener) =>
        credentialStore.onTokenChange((token) => {
          if (token === null) listener();
        }),
      onSessionUpdated: (listener) =>
        credentialStore.onTokenChange((token) => {
          if (token !== null) listener();
        }),
      onNavigateSession: () => () => undefined,
      onQuickCaptureHidden: () => () => undefined,
    };

    const wrapper = mount(App, {
      props: { hostBridge, customFetch: fakeFetch, customCreateWebSocket: createSocket },
    });

    await waitUntil(() => wrapper.find('[data-testid="auth-remote-only-toggle"]').exists());
    const authToggle = wrapper.get('[data-testid="auth-remote-only-toggle"]');
    expect(authToggle.attributes('aria-checked')).toBe('false');

    // Toggle Remote-Only before sign-in -> dev-login stays blocked while IPC is in flight
    await authToggle.trigger('click');
    await waitUntil(() => releaseDeferredMode !== null);
    const devBtn = wrapper.get('[data-testid="dev-login-btn"]');
    expect(devBtn.attributes('disabled')).toBeDefined();
    await devBtn.trigger('click');
    await flushUi();
    expect(events).toEqual(['setHostMode:start:remote_only']);

    // Finish mode persistence, then sign in
    releaseDeferredMode!();
    await waitUntil(() => authToggle.attributes('aria-checked') === 'true');
    expect(await credentialStore.getHostMode()).toBe('remote_only');
    expect(devBtn.attributes('disabled')).toBeUndefined();

    await devBtn.trigger('click');
    await waitUntil(() => wrapper.text().includes('Prime'));
    expect(events).toEqual([
      'setHostMode:start:remote_only',
      'setHostMode:done:remote_only',
      'auth:dev-login',
    ]);

    // Open Account Settings and toggle live to desktop_host without signing out
    await wrapper.get('[data-testid="open-settings-drawer-btn"]').trigger('click');
    await waitUntil(() => wrapper.find('[data-testid="settings-host-mode-toggle"]').exists());
    const settingsToggle = wrapper.get('[data-testid="settings-host-mode-toggle"]');
    expect(settingsToggle.attributes('aria-checked')).toBe('true');
    expect(wrapper.get('[data-testid="settings-host-mode-badge"]').text()).toContain('仅远程模式');

    await settingsToggle.trigger('click');
    await waitUntil(() => settingsToggle.attributes('aria-checked') === 'false');
    expect(await credentialStore.getHostMode()).toBe('desktop_host');
    expect(await credentialStore.getSessionToken()).toBe('desktop-mode-token-001');
    expect(wrapper.text()).toContain('Prime');

    // Main-process push updates UI reactively
    await credentialStore.setHostMode('remote_only');
    await waitUntil(() => settingsToggle.attributes('aria-checked') === 'true');

    // IPC failure surfaces error inline, and retry clears error & commits
    failNextSetHostMode = '磁盘写入失败';
    await settingsToggle.trigger('click');
    await waitUntil(() => wrapper.find('[data-testid="settings-host-mode-error"]').exists());
    expect(wrapper.get('[data-testid="settings-host-mode-error"]').text()).toContain('磁盘写入失败');
    expect(settingsToggle.attributes('aria-checked')).toBe('true');

    await settingsToggle.trigger('click');
    await waitUntil(() => settingsToggle.attributes('aria-checked') === 'false');
    expect(wrapper.find('[data-testid="settings-host-mode-error"]').exists()).toBe(false);
    expect(await credentialStore.getHostMode()).toBe('desktop_host');

    wrapper.unmount();
  });
});

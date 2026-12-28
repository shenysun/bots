import type {
  DesktopHostMode,
  DesktopPlatform,
  MachineToServerFrame,
  ServerToMachineFrame,
} from '@bots/protocol';
import { MachineCallDispatcher } from './machine-call-dispatcher.js';
import {
  createDefaultWebSocket,
  normalizeDesktopPlatform,
  parseServerFrame,
  type MachineBridgeClientOptions,
  type MachineBridgeSnapshot,
  type MachineBridgeStatus,
  type MachineCredentialSource,
  type MachineWebSocketLike,
} from './machine-bridge-types.js';

export {
  normalizeDesktopPlatform,
  type MachineBridgeClientOptions,
  type MachineBridgeSnapshot,
  type MachineBridgeStatus,
  type MachineCredentialSource,
  type MachineWebSocketLike,
};

const WS_OPEN = 1;
const DEFAULT_BASE_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * Platform-agnostic persistent reverse machine-bridge client.
 * Follows credential store token changes and maintains a single `/ws/machine` link.
 */
export class MachineBridgeClient {
  private readonly options: MachineBridgeClientOptions;
  private readonly fetchFn: typeof fetch;
  private readonly createWebSocket: (url: string) => MachineWebSocketLike;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly random: () => number;
  private readonly label: string;
  private readonly platform: DesktopPlatform;
  private readonly arch: string;
  private readonly capabilities: readonly string[] | undefined;

  private readonly listeners = new Set<
    (snapshot: MachineBridgeSnapshot) => void
  >();
  private readonly dispatcher: MachineCallDispatcher;
  private snapshot: MachineBridgeSnapshot = {
    status: 'stopped',
    hostMode: 'desktop_host',
    remoteUseEnabled: false,
    machine: null,
  };

  private socket: MachineWebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeToken: (() => void) | null = null;
  private reconnectAttempt = 0;
  private connectGen = 0;
  private hostMode: DesktopHostMode = 'desktop_host';
  private hostModeLoaded: boolean;
  private hostModeLoadPromise: Promise<boolean> | null = null;
  private hostModeEpoch = 0;
  private started = false;
  private disposed = false;

  constructor(options: MachineBridgeClientOptions) {
    this.options = options;
    this.hostModeLoaded = options.credentialStore.getHostMode === undefined;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.createWebSocket = options.createWebSocket ?? createDefaultWebSocket;
    this.baseDelayMs =
      options.baseReconnectDelayMs ?? DEFAULT_BASE_RECONNECT_DELAY_MS;
    this.maxDelayMs =
      options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    this.random = options.random ?? Math.random;
    this.label = options.label?.trim() || 'Desktop Host';
    this.platform = options.platform ?? 'linux';
    this.arch = options.arch?.trim() || 'unknown';
    this.capabilities =
      options.capabilities !== undefined ? [...options.capabilities] : undefined;
    this.dispatcher = new MachineCallDispatcher({
      toolHandler: options.toolHandler,
      tombstoneMaxEntries: options.tombstoneMaxEntries,
      tombstoneTtlMs: options.tombstoneTtlMs,
      sendResult: (frame) => {
        if (this.socket && this.socket.readyState === WS_OPEN) {
          this.sendFrame(this.socket, frame);
        }
      },
    });
  }

  getSnapshot(): MachineBridgeSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (snapshot: MachineBridgeSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.disposed || this.started) {
      return;
    }
    this.started = true;
    this.unsubscribeToken = this.options.credentialStore.onTokenChange(
      (token) => this.handleTokenChange(token),
    );
    const gen = this.connectGen;
    if (this.hostModeLoaded) {
      this.connectFromStoredToken(gen);
      return;
    }
    void this.ensureHostModeLoaded().then((loaded) => {
      if (loaded) {
        this.connectFromStoredToken(gen);
      }
    });
  }

  setHostMode(mode: DesktopHostMode): void {
    if (this.disposed) {
      return;
    }
    const prevMode = this.hostMode;
    const wasLoaded = this.hostModeLoaded;
    this.hostModeEpoch += 1;
    this.hostMode = mode;
    this.hostModeLoaded = true;

    if (mode === 'remote_only') {
      this.stopConnection();
      return;
    }

    this.updateSnapshot({ ...this.snapshot, hostMode: 'desktop_host' });
    if (
      this.started &&
      (prevMode === 'remote_only' ||
        !wasLoaded ||
        (this.snapshot.status === 'stopped' && !this.socket))
    ) {
      const gen = ++this.connectGen;
      this.reconnectAttempt = 0;
      this.clearReconnectTimer();
      this.connectFromStoredToken(gen);
    }
  }

  setRemoteUseEnabled(enabled: boolean): boolean {
    if (!enabled) {
      this.dispatcher.setRemoteUseEnabled(false);
    }
    if (!this.socket || this.socket.readyState !== WS_OPEN) {
      return false;
    }
    this.sendFrame(this.socket, {
      type: 'machine.remoteUse.set',
      enabled,
    });
    return true;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.started = false;
    this.unsubscribeToken?.();
    this.unsubscribeToken = null;
    this.stopConnection();
    this.listeners.clear();
  }

  private isConnectBlocked(gen: number): boolean {
    return (
      this.disposed ||
      !this.started ||
      gen !== this.connectGen ||
      !this.hostModeLoaded ||
      this.hostMode === 'remote_only'
    );
  }

  private ensureHostModeLoaded(): Promise<boolean> {
    if (this.hostModeLoaded) {
      return Promise.resolve(true);
    }
    if (this.hostModeLoadPromise) {
      return this.hostModeLoadPromise;
    }
    if (!this.options.credentialStore.getHostMode) {
      this.hostModeLoaded = true;
      return Promise.resolve(true);
    }
    const epoch = this.hostModeEpoch;
    this.hostModeLoadPromise = this.options.credentialStore.getHostMode().then(
      (mode) => {
        this.hostModeLoadPromise = null;
        if (!this.disposed && epoch === this.hostModeEpoch) {
          this.hostMode = mode;
          this.hostModeLoaded = true;
          if (this.snapshot.hostMode !== mode) {
            this.updateSnapshot({ ...this.snapshot, hostMode: mode });
          }
        }
        return this.hostModeLoaded;
      },
      () => {
        this.hostModeLoadPromise = null;
        return false;
      },
    );
    return this.hostModeLoadPromise;
  }

  private connectFromStoredToken(gen: number): void {
    if (this.isConnectBlocked(gen)) {
      return;
    }
    void this.options.credentialStore
      .getSessionToken()
      .then((token) => {
        if (this.isConnectBlocked(gen) || !token) {
          return;
        }
        void this.connectWithToken(token);
      })
      .catch(() => undefined);
  }

  private handleTokenChange(token: string | null): void {
    if (this.disposed) {
      return;
    }
    if (!token) {
      this.stopConnection();
      return;
    }
    if (this.hostModeLoaded && this.hostMode === 'remote_only') {
      return;
    }
    const gen = ++this.connectGen;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    if (!this.hostModeLoaded) {
      void this.ensureHostModeLoaded().then((loaded) => {
        if (loaded && !this.isConnectBlocked(gen)) {
          void this.connectWithToken(token);
        }
      });
      return;
    }
    void this.connectWithToken(token);
  }

  private stopConnection(): void {
    this.connectGen += 1;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    this.dispatcher.resetConnection();
    this.closeActiveSocket(1000, 'Bridge stopped');
    this.updateSnapshot({
      status: 'stopped',
      hostMode: this.hostMode,
      remoteUseEnabled: false,
      machine: null,
    });
  }

  private closeActiveSocket(code: number, reason: string): void {
    this.dispatcher.resetConnection();
    if (!this.socket) {
      return;
    }
    const old = this.socket;
    this.socket = null;
    old.onopen = null;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    try {
      old.close(code, reason);
    } catch {
      // Ignore close errors
    }
  }

  private async connectWithToken(token: string): Promise<void> {
    if (
      this.disposed ||
      !this.started ||
      !this.hostModeLoaded ||
      this.hostMode === 'remote_only'
    ) {
      return;
    }
    const gen = ++this.connectGen;
    this.clearReconnectTimer();
    this.closeActiveSocket(1000, 'Reconnecting');
    this.updateSnapshot({
      ...this.snapshot,
      status: this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    });

    try {
      const machineId =
        await this.options.credentialStore.getOrCreateMachineId();
      if (this.isConnectBlocked(gen)) {
        return;
      }

      const ticket = await this.fetchMachineTicket(token);
      if (this.isConnectBlocked(gen)) {
        return;
      }
      if (ticket.kind === 'unauthorized') {
        await this.clearSessionTokenSafely();
        this.stopConnection();
        return;
      }
      if (ticket.kind === 'error') {
        this.scheduleReconnect(gen);
        return;
      }

      this.openSocket(ticket.ticket, machineId, gen);
    } catch {
      if (!this.isConnectBlocked(gen)) {
        this.scheduleReconnect(gen);
      }
    }
  }

  private async clearSessionTokenSafely(): Promise<void> {
    await this.options.credentialStore.clearSessionToken().catch(() => undefined);
  }

  private async fetchMachineTicket(
    token: string,
  ): Promise<
    | { kind: 'ok'; ticket: string }
    | { kind: 'unauthorized' }
    | { kind: 'error' }
  > {
    const res = await this.fetchFn(
      `${this.options.serverBaseUrl}/api/auth/ws-ticket`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ purpose: 'machine' }),
        credentials: 'omit',
      },
    );
    if (res.status === 401 || res.status === 403) {
      return { kind: 'unauthorized' };
    }
    if (!res.ok) {
      return { kind: 'error' };
    }
    const body = (await res.json()) as { ticket?: unknown };
    if (typeof body.ticket !== 'string' || body.ticket.length === 0) {
      return { kind: 'error' };
    }
    return { kind: 'ok', ticket: body.ticket };
  }

  private openSocket(ticket: string, machineId: string, gen: number): void {
    if (this.isConnectBlocked(gen)) {
      return;
    }
    const sep = this.options.serverMachineWsUrl.includes('?') ? '&' : '?';
    const url = `${this.options.serverMachineWsUrl}${sep}ticket=${encodeURIComponent(ticket)}`;
    const ws = this.createWebSocket(url);
    this.socket = ws;

    ws.onopen = () => {
      if (this.disposed || gen !== this.connectGen) {
        return;
      }
      this.sendFrame(ws, {
        type: 'machine.hello',
        machineId,
        label: this.label,
        platform: this.platform,
        arch: this.arch,
        appVersion: this.options.appVersion,
        supportsSecretInjection: true,
        ...(this.options.defaultCwd ? { defaultCwd: this.options.defaultCwd } : {}),
        ...(this.capabilities !== undefined
          ? { capabilities: [...this.capabilities] }
          : {}),
      });
    };

    ws.onmessage = (event) => {
      if (this.disposed || gen !== this.connectGen) {
        return;
      }
      const frame = parseServerFrame(event.data);
      if (frame) {
        this.handleServerFrame(ws, frame);
      }
    };

    ws.onclose = (event) => {
      this.handleSocketClose(ws, event.code, gen);
    };

    ws.onerror = () => {
      // Close handler manages reconnects
    };
  }

  private handleSocketClose(
    ws: MachineWebSocketLike,
    code: number | undefined,
    gen: number,
  ): void {
    if (this.socket === ws) {
      this.socket = null;
      this.dispatcher.resetConnection();
    }
    if (this.disposed || gen !== this.connectGen) {
      return;
    }
    if (code === 4001) {
      void this.clearSessionTokenSafely().finally(() => {
        if (!this.disposed && gen === this.connectGen) {
          this.stopConnection();
        }
      });
      return;
    }
    this.scheduleReconnect(gen);
  }

  private handleServerFrame(
    ws: MachineWebSocketLike,
    frame: ServerToMachineFrame,
  ): void {
    if (frame.type === 'machine.hello.ack') {
      this.reconnectAttempt = 0;
      this.dispatcher.setGeneration(frame.generation);
      this.dispatcher.setRemoteUseEnabled(frame.machine.remoteUseEnabled);
      this.updateSnapshot({
        status: 'connected',
        hostMode: this.hostMode,
        remoteUseEnabled: frame.machine.remoteUseEnabled,
        machine: frame.machine,
      });
    } else if (frame.type === 'machine.ping') {
      this.sendFrame(ws, { type: 'machine.pong', ts: frame.ts });
    } else if (frame.type === 'machine.remoteUse.updated') {
      this.dispatcher.setRemoteUseEnabled(frame.remoteUseEnabled);
      this.updateSnapshot({
        ...this.snapshot,
        remoteUseEnabled: frame.remoteUseEnabled,
        machine: this.snapshot.machine
          ? {
              ...this.snapshot.machine,
              remoteUseEnabled: frame.remoteUseEnabled,
            }
          : null,
      });
    } else if (frame.type === 'machine.call') {
      this.dispatcher.handleCall(frame);
    } else if (frame.type === 'machine.cancel') {
      this.dispatcher.handleCancel(frame);
    } else if (frame.type === 'machine.approval.requested') {
      this.options.onApprovalRequested?.(frame);
    } else if (frame.type === 'machine.activity.notified') {
      this.options.onActivityNotified?.(frame);
    }
  }

  private sendFrame(
    ws: MachineWebSocketLike,
    frame: MachineToServerFrame,
  ): void {
    if (ws.readyState === WS_OPEN) {
      ws.send(JSON.stringify(frame));
    }
  }

  private scheduleReconnect(gen: number): void {
    if (this.isConnectBlocked(gen)) {
      return;
    }
    this.clearReconnectTimer();
    const exp = Math.min(
      this.maxDelayMs,
      this.baseDelayMs * 2 ** this.reconnectAttempt,
    );
    this.reconnectAttempt += 1;
    // Jitter in [0.5, 1.0) of exponential backoff
    const delayMs = Math.max(0, Math.round(exp * (0.5 + this.random() * 0.5)));
    this.updateSnapshot({
      ...this.snapshot,
      status: 'reconnecting',
    });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.attemptReconnect(gen);
    }, delayMs);
  }

  private attemptReconnect(gen: number): void {
    if (this.isConnectBlocked(gen)) {
      return;
    }
    void this.options.credentialStore
      .getSessionToken()
      .then((token) => {
        if (this.isConnectBlocked(gen)) {
          return;
        }
        if (!token) {
          this.stopConnection();
          return;
        }
        void this.connectWithToken(token);
      })
      .catch(() => {
        if (!this.isConnectBlocked(gen)) {
          this.scheduleReconnect(gen);
        }
      });
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private updateSnapshot(next: MachineBridgeSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }
}

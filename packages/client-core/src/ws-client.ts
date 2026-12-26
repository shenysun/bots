import {
  WsFrameSchema,
  type ErrorCode,
  type WsEventFrame,
  type WsEventMap,
  type WsEventName,
  type WsMethodMap,
  type WsMethodName,
  type WsReqFrame,
  type WsResFrame,
} from '@bots/protocol';
import { WS_READY_STATE, type PlatformBridge, type WebSocketLike } from './platform-bridge.js';

export type WsConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting';

export class WsRpcError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'WsRpcError';
    this.code = code;
    this.details = details;
  }
}

export interface WsClientOptions {
  wsUrl: string;
  bridge: PlatformBridge;
  getTicket: () => Promise<string>;
  requestTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  baseReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
}

interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onResult?: (data: unknown) => void;
}

export class WsClient {
  private readonly wsUrl: string;
  private readonly bridge: PlatformBridge;
  private readonly getTicket: () => Promise<string>;
  private readonly requestTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;

  private ws: WebSocketLike | null = null;
  private status: WsConnectionStatus = 'disconnected';
  private intentionalDisconnect = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private connectPromise: Promise<void> | null = null;

  private readonly pending = new Map<string, PendingRequest>();
  private readonly statusListeners = new Set<(status: WsConnectionStatus) => void>();
  private readonly eventListeners = new Map<string, Set<(payload: unknown, frame: WsEventFrame) => void>>();

  constructor(options: WsClientOptions) {
    this.wsUrl = options.wsUrl;
    this.bridge = options.bridge;
    this.getTicket = options.getTicket;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25_000;
    this.baseReconnectDelayMs = options.baseReconnectDelayMs ?? 500;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 15_000;
  }

  getStatus(): WsConnectionStatus {
    return this.status;
  }

  onStatusChange(listener: (status: WsConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  onEvent<E extends WsEventName>(
    event: E,
    listener: (payload: WsEventMap[E], frame: WsEventFrame) => void,
  ): () => void {
    let set = this.eventListeners.get(event);
    if (!set) {
      set = new Set();
      this.eventListeners.set(event, set);
    }
    const wrapped = listener as (payload: unknown, frame: WsEventFrame) => void;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  async connect(): Promise<void> {
    if (this.status === 'connected') {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.intentionalDisconnect = false;
    this.clearReconnectTimer();

    this.connectPromise = this.openConnection();
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  disconnect(reason = 'Client disconnect'): void {
    this.intentionalDisconnect = true;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.rejectAllPending(new WsRpcError('NOT_CONNECTED', reason));

    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close(1000, reason);
      } catch {
        // Ignore close errors during cleanup
      }
    }
    this.setStatus('disconnected');
  }

  /**
   * Requests `method` and resolves with its answer. `onResult`, when given, is
   * called with the answer as its frame is read, ahead of any event frame read
   * after it. A continuation of the returned promise is not: frames read
   * together are all dispatched before it runs.
   */
  async call<M extends WsMethodName>(
    method: M,
    params: WsMethodMap[M]['params'],
    onResult?: (result: WsMethodMap[M]['result']) => void,
    options?: { readonly timeoutMs?: number },
  ): Promise<WsMethodMap[M]['result']> {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE.OPEN) {
      throw new WsRpcError('NOT_CONNECTED', 'WebSocket is not connected');
    }

    const id = this.bridge.randomUUID();
    const frame: WsReqFrame = {
      type: 'req',
      id,
      method,
      params,
    };

    return new Promise<WsMethodMap[M]['result']>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new WsRpcError('REQUEST_TIMEOUT', `Request ${method} timed out`));
      }, options?.timeoutMs ?? this.requestTimeoutMs);

      this.pending.set(id, {
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
        ...(onResult === undefined
          ? {}
          : { onResult: onResult as (data: unknown) => void }),
      });

      try {
        this.ws?.send(JSON.stringify(frame));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          err instanceof Error
            ? err
            : new WsRpcError('NOT_CONNECTED', 'Failed to send WebSocket frame'),
        );
      }
    });
  }

  private async openConnection(): Promise<void> {
    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    const ticket = await this.getTicket();
    const separator = this.wsUrl.includes('?') ? '&' : '?';
    const fullUrl = `${this.wsUrl}${separator}ticket=${encodeURIComponent(ticket)}`;

    await new Promise<void>((resolve, reject) => {
      const socket = this.bridge.createWebSocket(fullUrl);
      this.ws = socket;
      let settled = false;

      socket.onopen = () => {
        this.reconnectAttempt = 0;
        this.setStatus('connected');
        this.startHeartbeat();
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      socket.onmessage = (event) => {
        this.handleMessage(event.data);
      };

      socket.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new WsRpcError('NOT_CONNECTED', 'WebSocket connection failed'));
        }
      };

      socket.onclose = (event) => {
        this.stopHeartbeat();
        if (this.ws === socket) {
          this.ws = null;
        }
        this.rejectAllPending(
          new WsRpcError('NOT_CONNECTED', event.reason || 'WebSocket closed'),
        );

        if (!settled) {
          settled = true;
          reject(
            new WsRpcError(
              'NOT_CONNECTED',
              event.reason || `WebSocket closed (${event.code ?? 1006})`,
            ),
          );
        }

        if (this.intentionalDisconnect) {
          this.setStatus('disconnected');
        } else {
          this.scheduleReconnect();
        }
      };
    });
  }

  private handleMessage(raw: string | ArrayBuffer | Blob): void {
    if (typeof raw !== 'string') {
      return;
    }

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }

    const parsed = WsFrameSchema.safeParse(json);
    if (!parsed.success) {
      return;
    }

    const frame = parsed.data;
    if (frame.type === 'res') {
      this.handleResponseFrame(frame);
    } else if (frame.type === 'event') {
      this.handleEventFrame(frame);
    }
  }

  private handleResponseFrame(frame: WsResFrame): void {
    const entry = this.pending.get(frame.id);
    if (!entry) {
      return;
    }
    clearTimeout(entry.timer);
    this.pending.delete(frame.id);

    if (frame.ok) {
      try {
        entry.onResult?.(frame.data);
      } catch (err) {
        entry.reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      entry.resolve(frame.data);
    } else {
      const code = frame.error?.code ?? 'INTERNAL_ERROR';
      const message = frame.error?.message ?? 'Unknown WebSocket error';
      entry.reject(new WsRpcError(code, message, frame.error?.details));
    }
  }

  private handleEventFrame(frame: WsEventFrame): void {
    if (frame.event === 'session.revoked') {
      this.intentionalDisconnect = true;
    }

    const listeners = this.eventListeners.get(frame.event);
    if (!listeners) {
      return;
    }
    for (const listener of listeners) {
      listener(frame.payload, frame);
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      if (this.status !== 'connected') {
        return;
      }
      void this.call('system.ping', { ts: Date.now() }).catch(() => {
        // If heartbeat fails, close socket to trigger reconnect
        try {
          this.ws?.close(4000, 'Heartbeat timeout');
        } catch {
          // Ignore
        }
      });
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.setStatus('reconnecting');

    const exp = Math.min(this.reconnectAttempt, 6);
    const delay = Math.min(
      this.baseReconnectDelayMs * Math.pow(2, exp),
      this.maxReconnectDelayMs,
    );
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      if (this.intentionalDisconnect) {
        return;
      }
      void this.connect().catch(() => {
        if (!this.intentionalDisconnect) {
          this.scheduleReconnect();
        }
      });
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  private setStatus(next: WsConnectionStatus): void {
    if (this.status === next) {
      return;
    }
    this.status = next;
    for (const listener of this.statusListeners) {
      listener(next);
    }
  }
}

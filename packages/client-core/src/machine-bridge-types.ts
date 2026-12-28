import {
  ServerToMachineFrameSchema,
  type DesktopHostDto,
  type DesktopHostMode,
  type DesktopPlatform,
  type MachineActivityNotifiedFrame,
  type MachineApprovalRequestedFrame,
  type ServerToMachineFrame,
} from '@bots/protocol';
import type { MachineToolCallHandler } from './machine-call-dispatcher.js';

export type MachineBridgeStatus =
  | 'stopped'
  | 'connecting'
  | 'connected'
  | 'reconnecting';

export interface MachineBridgeSnapshot {
  readonly status: MachineBridgeStatus;
  readonly hostMode: DesktopHostMode;
  readonly remoteUseEnabled: boolean;
  readonly machine: DesktopHostDto | null;
}

export interface MachineCredentialSource {
  getSessionToken(): Promise<string | null>;
  getOrCreateMachineId(): Promise<string>;
  clearSessionToken(): Promise<void>;
  onTokenChange(listener: (token: string | null) => void): () => void;
  getHostMode?(): Promise<DesktopHostMode>;
}

export interface MachineWebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface MachineBridgeClientOptions {
  readonly serverBaseUrl: string;
  readonly serverMachineWsUrl: string;
  readonly credentialStore: MachineCredentialSource;
  readonly appVersion: string;
  readonly label?: string;
  readonly platform?: DesktopPlatform;
  readonly arch?: string;
  readonly defaultCwd?: string;
  readonly capabilities?: readonly string[];
  readonly fetchFn?: typeof fetch;
  readonly createWebSocket?: (url: string) => MachineWebSocketLike;
  readonly baseReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly random?: () => number;
  readonly toolHandler?: MachineToolCallHandler;
  readonly tombstoneMaxEntries?: number;
  readonly tombstoneTtlMs?: number;
  readonly onApprovalRequested?: (frame: MachineApprovalRequestedFrame) => void;
  readonly onActivityNotified?: (frame: MachineActivityNotifiedFrame) => void;
}

export function normalizeDesktopPlatform(raw: string): DesktopPlatform {
  if (raw === 'darwin' || raw === 'win32' || raw === 'linux') {
    return raw;
  }
  return 'linux';
}

export function createDefaultWebSocket(url: string): MachineWebSocketLike {
  const ws = new globalThis.WebSocket(url);
  const adapter: MachineWebSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data: string) => ws.send(data),
    close: (code?: number, reason?: string) => ws.close(code, reason),
  };
  ws.addEventListener('open', (ev) => adapter.onopen?.(ev));
  ws.addEventListener('message', (ev) => adapter.onmessage?.({ data: ev.data }));
  ws.addEventListener('close', (ev) =>
    adapter.onclose?.({ code: ev.code, reason: ev.reason }),
  );
  ws.addEventListener('error', (ev) => adapter.onerror?.(ev));
  return adapter;
}

export function parseServerFrame(raw: unknown): ServerToMachineFrame | null {
  const text =
    typeof raw === 'string'
      ? raw
      : raw instanceof ArrayBuffer
        ? new TextDecoder().decode(raw)
        : String(raw);
  try {
    const parsed = ServerToMachineFrameSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

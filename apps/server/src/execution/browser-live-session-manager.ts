import { StringDecoder } from 'node:string_decoder';
import {
  BROWSER_LIVE_IDLE_TIMEOUT_MS,
  BROWSER_LIVE_MAX_LEASE_MS,
  BROWSER_LIVE_WS_PATH,
  BrowserLiveBridgeEventSchema,
  BrowserLiveClientCommandSchema,
  encodeBrowserLiveFrameEnvelope,
  type BrowserLiveMode,
  type BrowserLiveOpenResult,
  type BrowserLiveServerMessage,
  type ErrorCode,
  type HandoffRegistryEntry,
} from '@bots/protocol';
import type { WebSocket } from 'ws';
import type {
  BrowserLiveWsTicketPayload,
  WsTicketStore,
} from '../auth/ws-ticket-store.js';
import type { CloudSandboxManager } from './cloud-sandbox-manager.js';
import {
  SystemSandboxClock,
  type SandboxClock,
  type SandboxTimerHandle,
} from './sandbox-idle-scheduler.js';
import type { SandboxStreamingCommandHandle } from './types.js';
import { WORKSPACE_ROOT } from './workspace-paths.js';

export const DEFAULT_BROWSER_LIVE_BRIDGE_PATH =
  '/opt/bots-browser/browser-live-bridge.mjs';
export const DEFAULT_MAX_BUFFERED_AMOUNT_BYTES = 1024 * 1024;
export const DEFAULT_MAX_JSONL_LINE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_INPUT_COMMANDS_PER_SECOND = 120;

/**
 * Narrow lookup interface matching HandoffRegistryEntry from @bots/protocol
 * so #97's HandoffRegistry plugs directly in without coupling.
 */
export interface HandoffLookup {
  getByApprovalId(approvalId: string): HandoffRegistryEntry | undefined;
}

export class BrowserLiveError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BrowserLiveError';
  }
}

export interface BrowserLiveSessionManagerOptions {
  wsTicketStore: WsTicketStore;
  cloudSandboxManager: CloudSandboxManager;
  handoffLookup?: HandoffLookup;
  bridgeScriptPath?: string;
  clock?: SandboxClock;
  idleTimeoutMs?: number;
  maxLeaseMs?: number;
  maxBufferedAmountBytes?: number;
  maxLineBytes?: number;
  maxInputCommandsPerSecond?: number;
}

interface ActiveLiveSession {
  readonly liveSessionId: string;
  readonly approvalId: string;
  readonly authSessionId: string;
  readonly generation: number;
  readonly socket: WebSocket;
  close(reason: string, wsCode?: number): Promise<void>;
}

function sendJson(socket: WebSocket, payload: BrowserLiveServerMessage): void {
  if (socket.readyState !== socket.OPEN) return;
  try { socket.send(JSON.stringify(payload)); } catch { /* closed concurrently */ }
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === socket.CLOSED || socket.readyState === socket.CLOSING) return;
  try { socket.close(code, reason.slice(0, 120)); } catch { /* ignore close errors */ }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function rawDataToUtf8(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data as ArrayBuffer).toString('utf8');
}

export class BrowserLiveSessionManager {
  private readonly wsTicketStore: WsTicketStore;
  private readonly cloudSandboxManager: CloudSandboxManager;
  private handoffLookup?: HandoffLookup;
  private readonly bridgeScriptPath: string;
  private readonly clock: SandboxClock;
  private readonly idleTimeoutMs: number;
  private readonly maxLeaseMs: number;
  private readonly maxBufferedAmountBytes: number;
  private readonly maxLineBytes: number;
  private readonly maxInputCommandsPerSecond: number;
  private readonly activeSessions = new Map<string, ActiveLiveSession>();
  private readonly latestGenerationBySession = new Map<string, number>();
  private generationCounter = 0;

  constructor(options: BrowserLiveSessionManagerOptions) {
    this.wsTicketStore = options.wsTicketStore;
    this.cloudSandboxManager = options.cloudSandboxManager;
    this.handoffLookup = options.handoffLookup;
    this.bridgeScriptPath =
      options.bridgeScriptPath ?? DEFAULT_BROWSER_LIVE_BRIDGE_PATH;
    this.clock = options.clock ?? new SystemSandboxClock();
    this.idleTimeoutMs = options.idleTimeoutMs ?? BROWSER_LIVE_IDLE_TIMEOUT_MS;
    this.maxLeaseMs = options.maxLeaseMs ?? BROWSER_LIVE_MAX_LEASE_MS;
    this.maxBufferedAmountBytes =
      options.maxBufferedAmountBytes ?? DEFAULT_MAX_BUFFERED_AMOUNT_BYTES;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_JSONL_LINE_BYTES;
    this.maxInputCommandsPerSecond =
      options.maxInputCommandsPerSecond ??
      DEFAULT_MAX_INPUT_COMMANDS_PER_SECOND;
  }

  setHandoffLookup(lookup: HandoffLookup): void {
    this.handoffLookup = lookup;
  }

  openSession(params: {
    userId: string;
    authSessionId: string;
    threadId: string;
    approvalId: string;
    mode: BrowserLiveMode;
  }): BrowserLiveOpenResult {
    const entry = this.handoffLookup?.getByApprovalId(params.approvalId);
    if (!entry) {
      throw new BrowserLiveError(
        'NOT_FOUND',
        'Handoff session not found or no longer pending.',
      );
    }
    if (entry.userId !== params.userId || entry.threadId !== params.threadId) {
      throw new BrowserLiveError(
        'FORBIDDEN',
        'Handoff session does not belong to this user or thread.',
      );
    }
    const expiresAtMs = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= this.clock.now()) {
      throw new BrowserLiveError(
        'NOT_FOUND',
        'Handoff session has expired.',
      );
    }

    const issued = this.wsTicketStore.issueBrowserLive({
      userId: params.userId,
      authSessionId: params.authSessionId,
      threadId: params.threadId,
      approvalId: params.approvalId,
      liveSessionId: entry.liveSessionId,
      mode: params.mode,
    });

    return {
      ticket: issued.ticket,
      expiresAt: issued.expiresAt.toISOString(),
      liveSessionId: entry.liveSessionId,
      mode: params.mode,
      wsPath: BROWSER_LIVE_WS_PATH,
    };
  }

  async attachSocket(
    socket: WebSocket,
    payload: BrowserLiveWsTicketPayload,
  ): Promise<void> {
    const entry = this.handoffLookup?.getByApprovalId(payload.approvalId);
    if (
      !entry ||
      entry.userId !== payload.userId ||
      entry.threadId !== payload.threadId ||
      entry.liveSessionId !== payload.liveSessionId
    ) {
      closeSocket(socket, 4003, 'Handoff session invalid or no longer pending');
      return;
    }

    const remainingHandoffMs = Date.parse(entry.expiresAt) - this.clock.now();
    if (!Number.isFinite(remainingHandoffMs) || remainingHandoffMs <= 0) {
      closeSocket(socket, 4004, 'Handoff session expired');
      return;
    }

    const leaseMs = Math.min(this.maxLeaseMs, remainingHandoffMs);
    const generation = ++this.generationCounter;
    this.latestGenerationBySession.set(payload.liveSessionId, generation);

    // Replace previous viewer for the same liveSessionId before attaching new one.
    const previous = this.activeSessions.get(payload.liveSessionId);
    if (previous) {
      await previous.close('Replaced by another viewer', 4009);
    }

    // A newer viewer superseded this attachment while awaiting previous teardown.
    if (this.latestGenerationBySession.get(payload.liveSessionId) !== generation) {
      closeSocket(socket, 4009, 'Replaced by another viewer');
      return;
    }

    let closed = false;
    let closePromise: Promise<void> | null = null;
    let bridgeHandle: SandboxStreamingCommandHandle | null = null;
    let releaseSandbox: (() => void) | null = null;
    let idleTimer: SandboxTimerHandle | null = null;
    let leaseTimer: SandboxTimerHandle | null = null;
    let fallbackSent = false;
    const stdoutDecoder = new StringDecoder('utf8');
    let stdoutBuffer = '';
    let currentMode: BrowserLiveMode = payload.mode;
    let inputChain: Promise<void> = Promise.resolve();
    let inputWindowStartMs = this.clock.now();
    let inputWindowCount = 0;

    const clearTimers = () => {
      if (idleTimer !== null) { this.clock.clearTimeout(idleTimer); idleTimer = null; }
      if (leaseTimer !== null) { this.clock.clearTimeout(leaseTimer); leaseTimer = null; }
    };

    const resetIdleTimer = () => {
      if (closed || this.idleTimeoutMs <= 0) return;
      if (idleTimer !== null) this.clock.clearTimeout(idleTimer);
      idleTimer = this.clock.setTimeout(() => {
        idleTimer = null;
        void session.close('Live view idle timeout', 4008);
      }, this.idleTimeoutMs);
    };

    const sendFallback = async (reason: string) => {
      if (closed || fallbackSent) return;
      fallbackSent = true;
      try {
        const target = this.cloudSandboxManager.getTargetForBot(
          payload.userId,
          entry.botId,
        );
        const shot = await target.browserScreenshot({
          threadId: entry.threadId,
          tabId: entry.tabId,
        });
        if (closed) return;
        sendJson(socket, {
          type: 'fallback_screenshot',
          url: shot.url,
          title: shot.title,
          mimeType: shot.mimeType,
          base64: shot.base64,
          width: shot.width,
          height: shot.height,
          reason,
        });
      } catch (err) {
        if (closed) return;
        sendJson(socket, {
          type: 'unavailable',
          reason:
            err instanceof Error
              ? err.message
              : `${reason} (fallback screenshot unavailable)`,
        });
      }
    };

    const activeMap = this.activeSessions;
    const latestGenMap = this.latestGenerationBySession;
    const session: ActiveLiveSession = {
      liveSessionId: payload.liveSessionId,
      approvalId: payload.approvalId,
      authSessionId: payload.authSessionId,
      generation,
      socket,
      close(reason: string, wsCode = 1000) {
        if (closePromise) return closePromise;
        closed = true;
        clearTimers();

        closePromise = (async () => {
          try {
            const handle = bridgeHandle;
            bridgeHandle = null;
            if (handle) {
              await handle
                .sendInput(`${JSON.stringify({ type: 'stop', reason })}\n`)
                .catch(() => undefined);
              await handle.closeInput().catch(() => undefined);
              await handle.kill().catch(() => undefined);
            }

            const release = releaseSandbox;
            releaseSandbox = null;
            release?.();

            closeSocket(socket, wsCode, reason);
          } finally {
            if (activeMap.get(payload.liveSessionId) === session) {
              activeMap.delete(payload.liveSessionId);
            }
            if (latestGenMap.get(payload.liveSessionId) === generation) {
              latestGenMap.delete(payload.liveSessionId);
            }
          }
        })();
        return closePromise;
      },
    };

    activeMap.set(payload.liveSessionId, session);

    socket.once('close', () => {
      void session.close('Viewer disconnected', 1000);
    });
    socket.once('error', () => {
      void session.close('Viewer socket error', 1011);
    });
    socket.on('message', (data, isBinary) => {
      resetIdleTimer();
      if (isBinary || closed) return;
      let raw: unknown;
      try {
        raw = JSON.parse(rawDataToUtf8(data));
      } catch {
        sendJson(socket, { type: 'input_rejected', code: 'VALIDATION_ERROR', message: 'Invalid live view command JSON.' });
        return;
      }
      const parsed = BrowserLiveClientCommandSchema.safeParse(raw);
      if (!parsed.success) {
        sendJson(socket, {
          type: 'input_rejected',
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Invalid live view command.',
        });
        return;
      }
      const cmd = parsed.data;
      if (cmd.type === 'stop') {
        void session.close(cmd.reason ?? 'Viewer requested stop', 1000);
        return;
      }
      if (cmd.type === 'set_mode') {
        inputChain = inputChain.then(async () => {
          if (closed || !bridgeHandle) return;
          await bridgeHandle
            .sendInput(`${JSON.stringify(cmd)}\n`)
            .catch(() => undefined);
        });
        return;
      }
      if (currentMode !== 'takeover') {
        sendJson(socket, {
          type: 'input_rejected',
          code: 'VIEW_MODE_READ_ONLY',
          message: 'Input rejected while live view is in view mode.',
        });
        return;
      }
      const now = this.clock.now();
      if (now - inputWindowStartMs >= 1000) {
        inputWindowStartMs = now;
        inputWindowCount = 0;
      }
      if (inputWindowCount >= this.maxInputCommandsPerSecond) {
        sendJson(socket, {
          type: 'input_rejected',
          code: 'RATE_LIMITED',
          message: 'Input rate limit exceeded.',
        });
        return;
      }
      inputWindowCount += 1;
      inputChain = inputChain.then(async () => {
        if (closed || !bridgeHandle) return;
        await bridgeHandle
          .sendInput(`${JSON.stringify(cmd)}\n`)
          .catch(() => undefined);
      });
    });

    leaseTimer = this.clock.setTimeout(() => {
      leaseTimer = null;
      void session.close('Live view max lease reached', 4008);
    }, leaseMs);
    resetIdleTimer();

    try {
      const acquired = await this.cloudSandboxManager.acquireStreamingInstance(
        payload.userId,
      );
      releaseSandbox = acquired.release;

      if (closed) {
        releaseSandbox();
        releaseSandbox = null;
        return;
      }

      if (typeof acquired.instance.startStreamingCommand !== 'function') {
        await sendFallback('Live streaming is not supported by this sandbox driver.');
        return;
      }

      const processStdoutText = (text: string, flush = false) => {
        if (closed) return;
        stdoutBuffer += text;
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = flush ? '' : (lines.pop() ?? '');
        if (Buffer.byteLength(stdoutBuffer, 'utf8') > this.maxLineBytes) {
          stdoutBuffer = '';
          void session.close('Bridge JSONL line exceeded limit', 1009);
          return;
        }
        for (const line of lines) {
          if (!line.trim()) continue;
          if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes) {
            void session.close('Bridge JSONL line exceeded limit', 1009);
            return;
          }
          let raw: unknown;
          try {
            raw = JSON.parse(line);
          } catch {
            continue;
          }
          const parsed = BrowserLiveBridgeEventSchema.safeParse(raw);
          if (!parsed.success) continue;
          const ev = parsed.data;
          if (ev.type === 'ready') {
            sendJson(socket, { type: 'ready', liveSessionId: ev.liveSessionId, tabId: ev.tabId, url: ev.url, title: ev.title, mode: ev.mode });
            continue;
          }
          if (ev.type === 'mode') {
            currentMode = ev.mode;
            sendJson(socket, { type: 'mode', mode: ev.mode });
            continue;
          }
          if (ev.type === 'frame') {
            if (socket.readyState !== socket.OPEN) continue;
            if (socket.bufferedAmount > this.maxBufferedAmountBytes) {
              void session.close('Viewer backpressure exceeded', 1013);
              return;
            }
            const jpeg = Buffer.from(ev.dataBase64, 'base64');
            const encoded = encodeBrowserLiveFrameEnvelope(ev.meta, jpeg);
            if (!encoded.ok) continue;
            const frameSeq = ev.meta.seq;
            try {
              socket.send(encoded.bytes, (err) => {
                if (closed) return;
                if (err) {
                  void session.close('WebSocket send failed', 1011);
                  return;
                }
                if (socket.bufferedAmount > this.maxBufferedAmountBytes) {
                  void session.close('Viewer backpressure exceeded', 1013);
                  return;
                }
                // Ack only after WS send callback completes and backpressure stays bounded.
                void bridgeHandle
                  ?.sendInput(
                    `${JSON.stringify({ type: 'ack', seq: frameSeq })}\n`,
                  )
                  .catch(() => undefined);
              });
            } catch {
              void session.close('WebSocket send failed', 1011);
            }
            continue;
          }
          if (ev.type === 'error') {
            if (ev.fatal) void sendFallback(ev.message);
            else sendJson(socket, { type: 'input_rejected', code: ev.code, message: ev.message });
            continue;
          }
          if (ev.type === 'stopped') {
            void session.close(ev.reason ?? 'Bridge stopped', 1000);
          }
        }
      };

      const handleStdoutChunk = (chunk: string | Uint8Array) => {
        const text =
          typeof chunk === 'string'
            ? chunk
            : stdoutDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        processStdoutText(text);
      };

      const command = `node ${shellQuote(this.bridgeScriptPath)}`;
      bridgeHandle = await acquired.instance.startStreamingCommand(command, {
        cwd: WORKSPACE_ROOT,
        timeoutMs: leaseMs,
        onStdout: handleStdoutChunk,
      });

      if (closed) {
        await bridgeHandle.kill().catch(() => undefined);
        bridgeHandle = null;
        return;
      }

      void bridgeHandle.wait().then(
        () => {
          if (!closed && !fallbackSent) {
            processStdoutText(stdoutDecoder.end(), true);
            void session.close('Bridge process exited', 1011);
          }
        },
        () => {
          if (!closed && !fallbackSent) {
            processStdoutText(stdoutDecoder.end(), true);
            void session.close('Bridge process failed', 1011);
          }
        },
      );

      await bridgeHandle.sendInput(
        `${JSON.stringify({
          type: 'start',
          liveSessionId: payload.liveSessionId,
          threadId: entry.threadId,
          tabId: entry.tabId,
          mode: payload.mode,
          quality: 60,
          maxWidth: 1280,
          maxHeight: 1280,
        })}\n`,
      );
    } catch (err) {
      await sendFallback(
        err instanceof Error ? err.message : 'Failed to start live view stream.',
      );
    }
  }

  async closeByLiveSessionId(
    liveSessionId: string,
    reason = 'Live session closed',
    wsCode = 1000,
  ): Promise<void> {
    const session = this.activeSessions.get(liveSessionId);
    if (!session) return;
    await session.close(reason, wsCode);
  }

  async closeByApprovalId(
    approvalId: string,
    reason = 'Handoff settled',
    wsCode = 1000,
  ): Promise<void> {
    const targets: ActiveLiveSession[] = [];
    for (const session of this.activeSessions.values()) {
      if (session.approvalId === approvalId) {
        targets.push(session);
      }
    }
    await Promise.all(targets.map((s) => s.close(reason, wsCode)));
  }

  async revokeByAuthSessionId(
    authSessionId: string,
    reason = 'Session revoked',
  ): Promise<void> {
    const targets: ActiveLiveSession[] = [];
    for (const session of this.activeSessions.values()) {
      if (session.authSessionId === authSessionId) {
        targets.push(session);
      }
    }
    await Promise.all(targets.map((s) => s.close(reason, 4001)));
  }

  async dispose(): Promise<void> {
    const targets = [...this.activeSessions.values()];
    await Promise.all(targets.map((s) => s.close('Server shutting down', 1001)));
  }

  getActiveSessionCount(): number {
    return this.activeSessions.size;
  }
}

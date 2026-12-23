import {
  BROWSER_LIVE_IDLE_TIMEOUT_MS,
  BROWSER_LIVE_MAX_LEASE_MS,
  BROWSER_LIVE_WS_PATH,
  BrowserLiveBridgeEventSchema,
  BrowserLiveClientCommandSchema,
  encodeBrowserLiveFrameEnvelope,
  type BrowserLiveMode,
  type BrowserLiveOpenResult,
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
}

interface ActiveLiveSession {
  readonly liveSessionId: string;
  readonly authSessionId: string;
  readonly generation: number;
  readonly socket: WebSocket;
  close(reason: string, wsCode?: number): Promise<void>;
}

function sendJson(socket: WebSocket, payload: Record<string, unknown>): void {
  if (socket.readyState !== socket.OPEN) return;
  try {
    socket.send(JSON.stringify(payload));
  } catch {
    // Socket may have closed concurrently.
  }
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === socket.CLOSED || socket.readyState === socket.CLOSING) {
    return;
  }
  try {
    socket.close(code, reason.slice(0, 120));
  } catch {
    // Ignore close errors.
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export class BrowserLiveSessionManager {
  private readonly wsTicketStore: WsTicketStore;
  private readonly cloudSandboxManager: CloudSandboxManager;
  private handoffLookup?: HandoffLookup;
  private readonly bridgeScriptPath: string;
  private readonly clock: SandboxClock;
  private readonly idleTimeoutMs: number;
  private readonly maxLeaseMs: number;
  private readonly activeSessions = new Map<string, ActiveLiveSession>();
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

    // Replace previous viewer for the same liveSessionId before attaching new one.
    const previous = this.activeSessions.get(payload.liveSessionId);
    if (previous) {
      await previous.close('Replaced by another viewer', 4009);
    }

    let closed = false;
    let bridgeHandle: SandboxStreamingCommandHandle | null = null;
    let releaseSandbox: (() => void) | null = null;
    let idleTimer: SandboxTimerHandle | null = null;
    let leaseTimer: SandboxTimerHandle | null = null;
    let fallbackSent = false;
    let stdoutBuffer = '';
    let currentMode: BrowserLiveMode = payload.mode;
    let inputChain: Promise<void> = Promise.resolve();

    const clearTimers = () => {
      if (idleTimer !== null) {
        this.clock.clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (leaseTimer !== null) {
        this.clock.clearTimeout(leaseTimer);
        leaseTimer = null;
      }
    };

    const resetIdleTimer = () => {
      if (closed || this.idleTimeoutMs <= 0) return;
      if (idleTimer !== null) {
        this.clock.clearTimeout(idleTimer);
      }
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

    const session: ActiveLiveSession = {
      liveSessionId: payload.liveSessionId,
      authSessionId: payload.authSessionId,
      generation,
      socket,
      async close(reason: string, wsCode = 1000) {
        if (closed) return;
        closed = true;
        clearTimers();

        const current = activeMap.get(payload.liveSessionId);
        if (
          current &&
          current.generation === generation &&
          current.socket === socket
        ) {
          activeMap.delete(payload.liveSessionId);
        }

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
      },
    };

    const activeMap = this.activeSessions;
    activeMap.set(payload.liveSessionId, session);

    socket.once('close', () => {
      void session.close('Viewer disconnected', 1000);
    });
    socket.on('message', (data, isBinary) => {
      // Any client activity resets the idle timer.
      resetIdleTimer();
      if (isBinary || closed) return;
      let raw: unknown;
      try {
        const text =
          typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Array.isArray(data)
                ? Buffer.concat(data).toString('utf8')
                : Buffer.from(data).toString('utf8');
        raw = JSON.parse(text);
      } catch {
        sendJson(socket, {
          type: 'input_rejected',
          code: 'VALIDATION_ERROR',
          message: 'Invalid live view command JSON.',
        });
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
        currentMode = cmd.mode;
        inputChain = inputChain
          .then(async () => {
            if (closed || !bridgeHandle) return;
            await bridgeHandle
              .sendInput(`${JSON.stringify(cmd)}\n`)
              .catch(() => undefined);
          })
          .then(() => {
            if (!closed) {
              sendJson(socket, { type: 'mode', mode: currentMode });
            }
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

      const handleStdoutChunk = (chunk: string) => {
        if (closed) return;
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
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
            sendJson(socket, {
              type: 'ready',
              liveSessionId: ev.liveSessionId,
              tabId: ev.tabId,
              url: ev.url,
              title: ev.title,
              mode: ev.mode,
            });
            continue;
          }
          if (ev.type === 'frame') {
            const jpeg = Buffer.from(ev.dataBase64, 'base64');
            const encoded = encodeBrowserLiveFrameEnvelope(ev.meta, jpeg);
            if (!encoded.ok) continue;
            if (socket.readyState === socket.OPEN) {
              try {
                socket.send(encoded.bytes);
              } catch {
                // Socket close handler will tear down.
              }
            }
            // Ack after WS send so Chromium continues emitting screencast frames.
            void bridgeHandle
              ?.sendInput(
                `${JSON.stringify({ type: 'ack', seq: ev.meta.seq })}\n`,
              )
              .catch(() => undefined);
            continue;
          }
          if (ev.type === 'error' && ev.fatal) {
            void sendFallback(ev.message);
            continue;
          }
          if (ev.type === 'stopped') {
            void session.close(ev.reason ?? 'Bridge stopped', 1000);
          }
        }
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
    this.activeSessions.clear();
  }

  getActiveSessionCount(): number {
    return this.activeSessions.size;
  }
}

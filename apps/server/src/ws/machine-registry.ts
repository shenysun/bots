import type { DesktopHostDto, ServerToMachineFrame } from '@bots/protocol';
import type { WebSocket } from 'ws';
import type { DesktopHostRecord } from '../repositories/types.js';

export interface RegisteredMachineConnection {
  readonly key: string;
  readonly userId: string;
  readonly machineId: string;
  readonly sessionId: string;
  readonly connectionId: string;
  readonly generation: number;
  readonly defaultCwd: string;
  readonly supportsSecretInjection: boolean;
  readonly capabilities: ReadonlySet<string>;
  readonly lastActivityAt: number;
  readonly socket: WebSocket;
}

function keyOf(userId: string, machineId: string): string {
  return `${userId}:${machineId}`;
}

function isOpen(socket: WebSocket): boolean {
  return socket.readyState === socket.OPEN;
}

const DEFAULT_REVOKE_CLOSE_TIMEOUT_MS = 1_500;

function closeSocketAndWait(
  socket: WebSocket,
  code: number,
  reason: string,
  timeoutMs: number,
): Promise<void> {
  if (socket.readyState === socket.CLOSED) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('close', finish);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        socket.terminate();
      } catch {
        // Ignore terminate errors on already-closed sockets
      }
      finish();
    }, timeoutMs);
    timer.unref?.();
    socket.once('close', finish);
    try {
      socket.close(code, reason);
    } catch {
      finish();
    }
  });
}

export function sendMachineFrame(
  socket: WebSocket,
  frame: ServerToMachineFrame,
): void {
  if (isOpen(socket)) {
    socket.send(JSON.stringify(frame));
  }
}

/**
 * In-memory registry of active `/ws/machine` connections.
 * Assigns a process-wide monotonically increasing `generation` fence per
 * registration so delayed close events from superseded sockets cannot clear
 * a newer active connection.
 */
export class MachineRegistry {
  private readonly connectionsByKey = new Map<
    string,
    RegisteredMachineConnection
  >();
  private readonly releasingByKey = new Map<string, Promise<void>>();
  private readonly revokeEpochByKey = new Map<string, number>();
  private readonly helloSeqByKey = new Map<string, number>();
  private nextGeneration = 0;

  register(input: {
    userId: string;
    machineId: string;
    sessionId: string;
    connectionId: string;
    socket: WebSocket;
    defaultCwd?: string;
    supportsSecretInjection?: boolean;
    capabilities?: readonly string[];
    now?: number;
  }): {
    connection: RegisteredMachineConnection;
    superseded: RegisteredMachineConnection | null;
  } {
    const key = keyOf(input.userId, input.machineId);
    const superseded = this.connectionsByKey.get(key) ?? null;
    const generation = ++this.nextGeneration;

    const connection: RegisteredMachineConnection = {
      key,
      userId: input.userId,
      machineId: input.machineId,
      sessionId: input.sessionId,
      connectionId: input.connectionId,
      generation,
      defaultCwd: input.defaultCwd ?? '~',
      supportsSecretInjection: input.supportsSecretInjection === true,
      capabilities: new Set(input.capabilities ?? []),
      lastActivityAt: input.now ?? Date.now(),
      socket: input.socket,
    };

    this.connectionsByKey.set(key, connection);

    if (superseded && superseded.socket !== input.socket) {
      try {
        superseded.socket.close(4002, 'Superseded by newer machine connection');
      } catch {
        // Ignore close errors on already-closing sockets
      }
    }

    return { connection, superseded };
  }

  unregisterIfMatch(
    userId: string,
    machineId: string,
    socket: WebSocket,
    generation: number,
  ): boolean {
    const key = keyOf(userId, machineId);
    if (this.releasingByKey.has(key)) {
      return false;
    }
    const current = this.connectionsByKey.get(key);
    if (!current) {
      return false;
    }
    if (current.socket !== socket || current.generation !== generation) {
      return false;
    }
    this.connectionsByKey.delete(key);
    return true;
  }

  getRevokeEpoch(userId: string, machineId: string): number {
    return this.revokeEpochByKey.get(keyOf(userId, machineId)) ?? 0;
  }

  bumpRevokeEpoch(userId: string, machineId: string): number {
    const key = keyOf(userId, machineId);
    const next = (this.revokeEpochByKey.get(key) ?? 0) + 1;
    this.revokeEpochByKey.set(key, next);
    return next;
  }

  beginHello(userId: string, machineId: string): number {
    const key = keyOf(userId, machineId);
    const next = (this.helloSeqByKey.get(key) ?? 0) + 1;
    this.helloSeqByKey.set(key, next);
    return next;
  }

  isLatestHello(userId: string, machineId: string, helloSeq: number): boolean {
    return this.helloSeqByKey.get(keyOf(userId, machineId)) === helloSeq;
  }

  canCleanupAbortedHello(
    userId: string,
    machineId: string,
    helloSeq: number,
  ): boolean {
    const key = keyOf(userId, machineId);
    return (
      !this.releasingByKey.has(key) &&
      !this.connectionsByKey.has(key) &&
      this.helloSeqByKey.get(key) === helloSeq
    );
  }

  isReleasing(userId: string, machineId: string): boolean {
    return this.releasingByKey.has(keyOf(userId, machineId));
  }

  async waitForRelease(userId: string, machineId: string): Promise<void> {
    const key = keyOf(userId, machineId);
    while (true) {
      const releasing = this.releasingByKey.get(key);
      if (!releasing) {
        return;
      }
      await releasing;
    }
  }

  /**
   * Two-phase async teardown for an active machine connection: marks the key
   * as releasing (inactive to queries and fenced against `unregisterIfMatch`),
   * closes the socket, and clears map entries only if references still match.
   */
  async revokeMachine(
    userId: string,
    machineId: string,
    options: {
      readonly code?: number;
      readonly reason?: string;
      readonly closeTimeoutMs?: number;
      readonly beforeRelease?: () => Promise<void>;
    } = {},
  ): Promise<RegisteredMachineConnection | null> {
    const key = keyOf(userId, machineId);
    this.revokeEpochByKey.set(key, (this.revokeEpochByKey.get(key) ?? 0) + 1);
    const inFlight = this.releasingByKey.get(key);
    if (inFlight) {
      await inFlight;
      return null;
    }
    const current = this.connectionsByKey.get(key);
    if (!current) {
      return null;
    }

    const code = options.code ?? 4001;
    const reason = options.reason ?? 'Desktop host removed';
    const closeTimeoutMs =
      options.closeTimeoutMs ?? DEFAULT_REVOKE_CLOSE_TIMEOUT_MS;

    let settleRelease!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      settleRelease = resolve;
    });
    // Register the releasing fence before closing so a synchronous `close`
    // event cannot race into `unregisterIfMatch`.
    this.releasingByKey.set(key, releasePromise);

    try {
      await closeSocketAndWait(current.socket, code, reason, closeTimeoutMs);
      await options.beforeRelease?.();
    } finally {
      if (this.connectionsByKey.get(key) === current) {
        this.connectionsByKey.delete(key);
      }
      if (this.releasingByKey.get(key) === releasePromise) {
        this.releasingByKey.delete(key);
      }
      settleRelease();
    }
    return current;
  }

  isOnline(userId: string, machineId: string): boolean {
    const key = keyOf(userId, machineId);
    if (this.releasingByKey.has(key)) {
      return false;
    }
    const conn = this.connectionsByKey.get(key);
    return conn !== undefined && isOpen(conn.socket);
  }

  getConnection(
    userId: string,
    machineId: string,
  ): RegisteredMachineConnection | null {
    const key = keyOf(userId, machineId);
    if (this.releasingByKey.has(key)) {
      return null;
    }
    return this.connectionsByKey.get(key) ?? null;
  }

  sendToMachine(
    userId: string,
    machineId: string,
    frame: ServerToMachineFrame,
  ): boolean {
    const conn = this.getConnection(userId, machineId);
    if (!conn || !isOpen(conn.socket)) {
      return false;
    }
    sendMachineFrame(conn.socket, frame);
    return true;
  }

  broadcastToUser(userId: string, frame: ServerToMachineFrame): number {
    let sent = 0;
    for (const conn of this.connectionsByKey.values()) {
      if (
        !this.releasingByKey.has(conn.key) &&
        conn.userId === userId &&
        isOpen(conn.socket)
      ) {
        sendMachineFrame(conn.socket, frame);
        sent += 1;
      }
    }
    return sent;
  }

  touchActivity(userId: string, machineId: string, now = Date.now()): void {
    const key = keyOf(userId, machineId);
    if (this.releasingByKey.has(key)) {
      return;
    }
    const current = this.connectionsByKey.get(key);
    if (!current || now <= current.lastActivityAt) {
      return;
    }
    this.connectionsByKey.set(key, {
      ...current,
      lastActivityAt: now,
    });
  }

  toDto(record: DesktopHostRecord): DesktopHostDto {
    const { userId: _userId, ...rest } = record;
    const key = keyOf(record.userId, record.machineId);
    const conn = this.releasingByKey.has(key)
      ? undefined
      : this.connectionsByKey.get(key);
    const online = conn !== undefined && isOpen(conn.socket);
    const lastSeenMs = Math.max(
      Date.parse(record.lastSeenAt) || 0,
      online ? conn.lastActivityAt : 0,
    );
    return {
      ...rest,
      online,
      lastSeenAt:
        lastSeenMs > 0 ? new Date(lastSeenMs).toISOString() : record.lastSeenAt,
    };
  }

  listDtos(records: readonly DesktopHostRecord[]): DesktopHostDto[] {
    return records.map((record) => this.toDto(record));
  }
}

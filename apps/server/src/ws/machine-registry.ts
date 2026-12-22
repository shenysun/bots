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
  readonly lastActivityAt: number;
  readonly socket: WebSocket;
}

function keyOf(userId: string, machineId: string): string {
  return `${userId}:${machineId}`;
}

function isOpen(socket: WebSocket): boolean {
  return socket.readyState === socket.OPEN;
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
  private nextGeneration = 0;

  register(input: {
    userId: string;
    machineId: string;
    sessionId: string;
    connectionId: string;
    socket: WebSocket;
    defaultCwd?: string;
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

  isOnline(userId: string, machineId: string): boolean {
    const conn = this.connectionsByKey.get(keyOf(userId, machineId));
    return conn !== undefined && isOpen(conn.socket);
  }

  getConnection(
    userId: string,
    machineId: string,
  ): RegisteredMachineConnection | null {
    return this.connectionsByKey.get(keyOf(userId, machineId)) ?? null;
  }

  sendToMachine(
    userId: string,
    machineId: string,
    frame: ServerToMachineFrame,
  ): boolean {
    const conn = this.connectionsByKey.get(keyOf(userId, machineId));
    if (!conn || !isOpen(conn.socket)) {
      return false;
    }
    sendMachineFrame(conn.socket, frame);
    return true;
  }

  broadcastToUser(userId: string, frame: ServerToMachineFrame): number {
    let sent = 0;
    for (const conn of this.connectionsByKey.values()) {
      if (conn.userId === userId && isOpen(conn.socket)) {
        sendMachineFrame(conn.socket, frame);
        sent += 1;
      }
    }
    return sent;
  }

  touchActivity(userId: string, machineId: string, now = Date.now()): void {
    const key = keyOf(userId, machineId);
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
    const conn = this.connectionsByKey.get(keyOf(record.userId, record.machineId));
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

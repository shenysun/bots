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

  toDto(record: DesktopHostRecord): DesktopHostDto {
    const { userId: _userId, ...rest } = record;
    return {
      ...rest,
      online: this.isOnline(record.userId, record.machineId),
    };
  }

  listDtos(records: readonly DesktopHostRecord[]): DesktopHostDto[] {
    return records.map((record) => this.toDto(record));
  }
}

import type {
  ErrorCode,
  WsEventFrame,
  WsEventMap,
  WsEventName,
  WsResFrame,
} from '@bots/protocol';
import type { WebSocket } from 'ws';

export interface ActiveConnection {
  connectionId: string;
  userId: string;
  sessionId: string;
  socket: WebSocket;
  channel?: 'client' | 'machine';
}

function isOpen(socket: WebSocket): boolean {
  return socket.readyState === socket.OPEN;
}

/** Sends a frame, unless the socket is no longer open. */
export function sendFrame(
  socket: WebSocket,
  frame: WsResFrame | WsEventFrame,
): void {
  if (isOpen(socket)) {
    socket.send(JSON.stringify(frame));
  }
}

/** Replies to request `id` with a protocol error. */
export function sendError(
  socket: WebSocket,
  id: string,
  code: ErrorCode,
  message: string,
  details?: unknown,
): void {
  sendFrame(socket, {
    type: 'res',
    id,
    ok: false,
    error: { code, message, ...(details !== undefined ? { details } : {}) },
  });
}

/** Every live connection, by user and by session. */
export class WsConnectionRegistry {
  private readonly connectionsByUser = new Map<
    string,
    Set<ActiveConnection>
  >();
  private readonly connectionsBySession = new Map<
    string,
    Set<ActiveConnection>
  >();
  private readonly userEventListeners = new Set<
    (userId: string, frame: WsEventFrame) => void
  >();

  subscribeUserEvents(
    listener: (userId: string, frame: WsEventFrame) => void,
  ): () => void {
    this.userEventListeners.add(listener);
    return () => {
      this.userEventListeners.delete(listener);
    };
  }

  register(connection: ActiveConnection): void {
    let userSet = this.connectionsByUser.get(connection.userId);
    if (!userSet) {
      userSet = new Set();
      this.connectionsByUser.set(connection.userId, userSet);
    }
    userSet.add(connection);

    let sessionSet = this.connectionsBySession.get(connection.sessionId);
    if (!sessionSet) {
      sessionSet = new Set();
      this.connectionsBySession.set(connection.sessionId, sessionSet);
    }
    sessionSet.add(connection);
  }

  unregister(connection: ActiveConnection): void {
    const userSet = this.connectionsByUser.get(connection.userId);
    if (userSet) {
      userSet.delete(connection);
      if (userSet.size === 0) {
        this.connectionsByUser.delete(connection.userId);
      }
    }

    const sessionSet = this.connectionsBySession.get(connection.sessionId);
    if (sessionSet) {
      sessionSet.delete(connection);
      if (sessionSet.size === 0) {
        this.connectionsBySession.delete(connection.sessionId);
      }
    }
  }

  /**
   * Sends one frame to every open connection of the user, and returns how many
   * it reached. A frame is sent as given: the events of a chat run carry the
   * run's `seq`, which is the only ordering the protocol promises.
   */
  broadcastFrame(userId: string, frame: WsEventFrame): number {
    for (const listener of this.userEventListeners) {
      try {
        listener(userId, frame);
      } catch {
        // Channel observer failures must never disrupt WS delivery.
      }
    }

    const userSet = this.connectionsByUser.get(userId);
    if (!userSet || userSet.size === 0) {
      return 0;
    }

    const serialized = JSON.stringify(frame);
    let sentCount = 0;
    for (const conn of userSet) {
      if ((conn.channel ?? 'client') === 'client' && isOpen(conn.socket)) {
        conn.socket.send(serialized);
        sentCount += 1;
      }
    }
    return sentCount;
  }

  broadcastToUser<E extends WsEventName>(
    userId: string,
    event: E,
    payload: WsEventMap[E],
  ): number {
    return this.broadcastFrame(userId, { type: 'event', event, payload });
  }

  revokeSessionConnections(
    sessionId: string,
    reason = 'Session revoked',
  ): void {
    const sessionSet = this.connectionsBySession.get(sessionId);
    if (!sessionSet) {
      return;
    }

    for (const conn of [...sessionSet]) {
      if ((conn.channel ?? 'client') === 'client' && isOpen(conn.socket)) {
        sendFrame(conn.socket, {
          type: 'event',
          event: 'session.revoked',
          payload: { reason },
        });
      }
      conn.socket.close(4001, reason);
      this.unregister(conn);
    }
  }

  getConnectionCountForUser(userId: string): number {
    const userSet = this.connectionsByUser.get(userId);
    if (!userSet) {
      return 0;
    }
    let count = 0;
    for (const conn of userSet) {
      if ((conn.channel ?? 'client') === 'client') {
        count += 1;
      }
    }
    return count;
  }
}

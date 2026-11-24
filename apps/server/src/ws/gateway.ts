import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import {
  ChatSendParamsSchema,
  SystemPingParamsSchema,
  ThreadsCreateParamsSchema,
  ThreadsDeleteParamsSchema,
  ThreadsListParamsSchema,
  ThreadsMessagesListParamsSchema,
  WsFrameSchema,
  type ErrorCode,
  type WsEventFrame,
  type WsEventMap,
  type WsEventName,
  type WsReqFrame,
  type WsResFrame,
} from '@bots/protocol';
import type { WsTicketStore } from '../auth/ws-ticket-store.js';
import type { CloudSandboxManager } from '../execution/cloud-sandbox-manager.js';
import {
  ThreadNotFoundError,
  type ThreadOrchestrator,
} from '../orchestrator/thread-orchestrator.js';
import type { BotsRepository } from '../repositories/types.js';

interface ActiveConnection {
  connectionId: string;
  userId: string;
  sessionId: string;
  socket: WebSocket;
}

export class WsConnectionRegistry {
  private readonly connectionsByUser = new Map<string, Set<ActiveConnection>>();
  private readonly connectionsBySession = new Map<string, Set<ActiveConnection>>();
  private userSeq = new Map<string, number>();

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

  broadcastToUser<E extends WsEventName>(
    userId: string,
    event: E,
    payload: WsEventMap[E],
  ): number {
    const userSet = this.connectionsByUser.get(userId);
    if (!userSet || userSet.size === 0) {
      return 0;
    }

    const nextSeq = (this.userSeq.get(userId) ?? 0) + 1;
    this.userSeq.set(userId, nextSeq);

    const frame: WsEventFrame = {
      type: 'event',
      event,
      seq: nextSeq,
      payload,
    };
    const serialized = JSON.stringify(frame);

    let sentCount = 0;
    for (const conn of userSet) {
      if (conn.socket.readyState === 1) {
        conn.socket.send(serialized);
        sentCount += 1;
      }
    }
    return sentCount;
  }

  revokeSessionConnections(sessionId: string, reason = 'Session revoked'): void {
    const sessionSet = this.connectionsBySession.get(sessionId);
    if (!sessionSet) {
      return;
    }

    const frame: WsEventFrame = {
      type: 'event',
      event: 'session.revoked',
      payload: { reason },
    };
    const serialized = JSON.stringify(frame);

    for (const conn of [...sessionSet]) {
      if (conn.socket.readyState === 1) {
        conn.socket.send(serialized);
      }
      conn.socket.close(4001, reason);
      this.unregister(conn);
    }
  }

  getConnectionCountForUser(userId: string): number {
    return this.connectionsByUser.get(userId)?.size ?? 0;
  }
}

function sendRes(socket: WebSocket, frame: WsResFrame): void {
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(frame));
  }
}

function sendError(
  socket: WebSocket,
  id: string,
  code: ErrorCode,
  message: string,
  details?: unknown,
): void {
  sendRes(socket, {
    type: 'res',
    id,
    ok: false,
    error: { code, message, ...(details !== undefined ? { details } : {}) },
  });
}

async function handleReqFrame(
  req: WsReqFrame,
  conn: ActiveConnection,
  deps: {
    repository: BotsRepository;
    registry: WsConnectionRegistry;
    orchestrator: ThreadOrchestrator;
    cloudSandboxManager?: CloudSandboxManager;
  },
): Promise<void> {
  const { repository, registry, orchestrator, cloudSandboxManager } = deps;
  switch (req.method) {
    case 'system.ping': {
      const parsed = SystemPingParamsSchema.safeParse(req.params ?? {});
      if (!parsed.success) {
        sendError(conn.socket, req.id, 'VALIDATION_ERROR', 'Invalid ping params');
        return;
      }
      sendRes(conn.socket, {
        type: 'res',
        id: req.id,
        ok: true,
        data: {
          pong: true,
          ts: parsed.data.ts,
          serverTime: new Date().toISOString(),
        },
      });
      return;
    }

    case 'bots.list': {
      const bots = await repository.listBotsByUserId(conn.userId);
      sendRes(conn.socket, {
        type: 'res',
        id: req.id,
        ok: true,
        data: { bots },
      });
      return;
    }

    case 'threads.list': {
      const parsed = ThreadsListParamsSchema.safeParse(req.params);
      if (!parsed.success) {
        sendError(
          conn.socket,
          req.id,
          'VALIDATION_ERROR',
          'botId is required for threads.list',
        );
        return;
      }
      const bot = await repository.findBotByIdForUser(
        parsed.data.botId,
        conn.userId,
      );
      if (!bot) {
        sendError(conn.socket, req.id, 'NOT_FOUND', 'Bot not found');
        return;
      }
      const threads = await repository.listThreadsByBotId(
        parsed.data.botId,
        conn.userId,
      );
      sendRes(conn.socket, {
        type: 'res',
        id: req.id,
        ok: true,
        data: { threads },
      });
      return;
    }

    case 'threads.create': {
      const parsed = ThreadsCreateParamsSchema.safeParse(req.params);
      if (!parsed.success) {
        sendError(
          conn.socket,
          req.id,
          'VALIDATION_ERROR',
          'Invalid threads.create params',
        );
        return;
      }
      const created = await repository.createThread({
        botId: parsed.data.botId,
        userId: conn.userId,
        title: parsed.data.title,
      });
      if (!created) {
        sendError(conn.socket, req.id, 'NOT_FOUND', 'Bot not found');
        return;
      }
      const { sdkSessionId: _sdk, ...threadDto } = created;
      const threads = await repository.listThreadsByBotId(
        parsed.data.botId,
        conn.userId,
      );
      registry.broadcastToUser(conn.userId, 'threads.updated', {
        botId: parsed.data.botId,
        threads,
      });
      sendRes(conn.socket, {
        type: 'res',
        id: req.id,
        ok: true,
        data: { thread: threadDto },
      });
      return;
    }

    case 'threads.delete': {
      const parsed = ThreadsDeleteParamsSchema.safeParse(req.params);
      if (!parsed.success) {
        sendError(
          conn.socket,
          req.id,
          'VALIDATION_ERROR',
          'threadId is required for threads.delete',
        );
        return;
      }
      const deleted = await repository.softDeleteThread(
        parsed.data.threadId,
        conn.userId,
      );
      if (!deleted) {
        sendError(conn.socket, req.id, 'NOT_FOUND', 'Thread not found');
        return;
      }
      await orchestrator.releaseLease(deleted.threadId);
      const threads = await repository.listThreadsByBotId(
        deleted.botId,
        conn.userId,
      );
      registry.broadcastToUser(conn.userId, 'threads.updated', {
        botId: deleted.botId,
        threads,
      });
      sendRes(conn.socket, {
        type: 'res',
        id: req.id,
        ok: true,
        data: {
          deleted: true,
          threadId: deleted.threadId,
          botId: deleted.botId,
        },
      });
      return;
    }

    case 'threads.messages.list': {
      const parsed = ThreadsMessagesListParamsSchema.safeParse(req.params);
      if (!parsed.success) {
        sendError(
          conn.socket,
          req.id,
          'VALIDATION_ERROR',
          'threadId is required for threads.messages.list',
        );
        return;
      }
      const messages = await orchestrator.loadThreadMessages(
        parsed.data.threadId,
        conn.userId,
      );
      if (!messages) {
        sendError(conn.socket, req.id, 'NOT_FOUND', 'Thread not found');
        return;
      }
      sendRes(conn.socket, {
        type: 'res',
        id: req.id,
        ok: true,
        data: { threadId: parsed.data.threadId, messages },
      });
      return;
    }

    case 'chat.send': {
      const parsed = ChatSendParamsSchema.safeParse(req.params);
      if (!parsed.success) {
        sendError(
          conn.socket,
          req.id,
          'VALIDATION_ERROR',
          'Invalid chat.send params',
        );
        return;
      }
      try {
        const result = await orchestrator.startChatTurn({
          userId: conn.userId,
          threadId: parsed.data.threadId,
          content: parsed.data.content,
        });
        sendRes(conn.socket, {
          type: 'res',
          id: req.id,
          ok: true,
          data: result,
        });
      } catch (err) {
        if (err instanceof ThreadNotFoundError) {
          sendError(conn.socket, req.id, 'NOT_FOUND', 'Thread not found');
          return;
        }
        throw err;
      }
      return;
    }

    case 'execution.status.get': {
      const status = cloudSandboxManager
        ? await cloudSandboxManager.getExecutionTargetStatus(conn.userId)
        : {
            kind: 'cloud_sandbox' as const,
            status: 'uninitialized' as const,
            label: 'Personal Cloud Sandbox',
          };
      sendRes(conn.socket, {
        type: 'res',
        id: req.id,
        ok: true,
        data: { status },
      });
      return;
    }

    default: {
      sendError(
        conn.socket,
        req.id,
        'NOT_FOUND',
        `Unknown method: ${req.method}`,
      );
    }
  }
}

export function registerWsGateway(
  app: FastifyInstance,
  deps: {
    repository: BotsRepository;
    wsTicketStore: WsTicketStore;
    registry: WsConnectionRegistry;
    orchestrator: ThreadOrchestrator;
    cloudSandboxManager?: CloudSandboxManager;
  },
): void {
  app.get('/ws', { websocket: true }, async (socket, request) => {
    const query = request.query as Record<string, string | undefined>;
    const ticket = typeof query.ticket === 'string' ? query.ticket : '';

    if (!ticket) {
      socket.close(4001, 'Missing WebSocket ticket');
      return;
    }

    const consumed = deps.wsTicketStore.consume(ticket);
    if (!consumed.ok) {
      socket.close(
        4001,
        consumed.reason === 'expired'
          ? 'WebSocket ticket expired'
          : 'Invalid WebSocket ticket',
      );
      return;
    }

    const user = await deps.repository.findUserById(consumed.payload.userId);
    if (!user) {
      socket.close(4001, 'User not found');
      return;
    }

    const connectionId = randomUUID();
    const conn: ActiveConnection = {
      connectionId,
      userId: user.id,
      sessionId: consumed.payload.sessionId,
      socket,
    };

    deps.registry.register(conn);

    const executionTargetStatus = deps.cloudSandboxManager
      ? await deps.cloudSandboxManager.getExecutionTargetStatus(user.id)
      : undefined;

    const readyEvent: WsEventFrame = {
      type: 'event',
      event: 'connection.ready',
      payload: {
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          createdAt: user.createdAt,
        },
        connectionId,
        ...(executionTargetStatus ? { executionTargetStatus } : {}),
      },
    };
    socket.send(JSON.stringify(readyEvent));

    socket.on('message', (raw) => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return;
      }
      const parsed = WsFrameSchema.safeParse(json);
      if (!parsed.success || parsed.data.type !== 'req') {
        return;
      }
      void handleReqFrame(parsed.data, conn, {
        repository: deps.repository,
        registry: deps.registry,
        orchestrator: deps.orchestrator,
        cloudSandboxManager: deps.cloudSandboxManager,
      }).catch(() => {
        sendError(
          conn.socket,
          parsed.data.type === 'req' ? parsed.data.id : 'unknown',
          'INTERNAL_ERROR',
          'Internal server error',
        );
      });
    });

    socket.on('close', () => {
      deps.registry.unregister(conn);
    });
  });
}

import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  WsFrameSchema,
  type ExecutionTargetStatus,
  type TicketPurpose,
  type UserDto,
  type WsEventFrame,
  type WsFrame,
} from '@bots/protocol';
import type { WebSocket } from 'ws';
import type { WsTicketStore } from '../auth/ws-ticket-store.js';
import type { BotsRepository } from '../repositories/types.js';
import {
  sendError,
  sendFrame,
  WsConnectionRegistry,
  type ActiveConnection,
} from './connection.js';
import {
  attachMachineSocket,
  type MachineGatewayConfig,
} from './machine-gateway.js';
import { MachineRegistry } from './machine-registry.js';
import { handleReqFrame, type RequestDeps } from './request-handlers.js';

export { MachineRegistry, WsConnectionRegistry };

export interface WsGatewayDeps extends RequestDeps {
  wsTicketStore: WsTicketStore;
  machineGatewayConfig?: MachineGatewayConfig;
}

export function registerWsGateway(
  app: FastifyInstance,
  deps: WsGatewayDeps,
): void {
  const machineRegistry = deps.machineRegistry ?? new MachineRegistry();
  const requestDeps: RequestDeps = { ...deps, machineRegistry };

  app.get('/ws', { websocket: true }, async (socket, request) => {
    const admitted = await admit(socket, request.query, deps);
    if (!admitted) {
      return;
    }
    const { conn, ready } = admitted;

    deps.registry.register(conn);
    sendFrame(socket, ready);

    socket.on('message', (raw) => {
      const frame = parseFrame(raw);
      if (frame?.type !== 'req') {
        return;
      }
      void handleReqFrame(frame, conn, requestDeps).catch(() => {
        sendError(
          conn.socket,
          frame.id,
          'INTERNAL_ERROR',
          'Internal server error',
        );
      });
    });

    socket.on('close', () => {
      deps.registry.unregister(conn);
    });
  });

  app.get('/ws/machine', { websocket: true }, async (socket, request) => {
    const earlyMessages: WebSocket.RawData[] = [];
    let earlyClosed = false;
    const onEarlyMessage = (raw: WebSocket.RawData) => {
      if (earlyMessages.length < 16) {
        earlyMessages.push(raw);
      }
    };
    const onEarlyClose = () => {
      earlyClosed = true;
    };
    socket.on('message', onEarlyMessage);
    socket.once('close', onEarlyClose);

    const verified = await verifyScopedTicket(
      socket,
      request.query,
      deps,
      'machine',
    );
    socket.off('message', onEarlyMessage);
    socket.off('close', onEarlyClose);
    if (!verified || earlyClosed) {
      return;
    }

    const machineConn: ActiveConnection = {
      connectionId: randomUUID(),
      userId: verified.user.id,
      sessionId: verified.sessionId,
      socket,
      channel: 'machine',
    };
    deps.registry.register(machineConn);
    attachMachineSocket(
      socket,
      machineConn,
      {
        repository: deps.repository,
        registry: deps.registry,
        machineRegistry,
        config: deps.machineGatewayConfig,
      },
      earlyMessages,
    );
  });
}

interface VerifiedTicketIdentity {
  readonly user: UserDto;
  readonly sessionId: string;
}

interface Admission {
  readonly conn: ActiveConnection;
  /** The first frame of the session, which tells the client who it is. */
  readonly ready: WsEventFrame;
}

async function verifyScopedTicket(
  socket: WebSocket,
  query: unknown,
  deps: Pick<WsGatewayDeps, 'wsTicketStore' | 'repository'>,
  expectedPurpose: TicketPurpose,
): Promise<VerifiedTicketIdentity | null> {
  const ticket = ticketOf(query);
  if (!ticket) {
    socket.close(4001, 'Missing WebSocket ticket');
    return null;
  }

  const consumed = deps.wsTicketStore.consume(ticket, expectedPurpose);
  if (!consumed.ok) {
    socket.close(4001, 'Invalid or expired WebSocket ticket');
    return null;
  }

  const user = await deps.repository.findUserById(consumed.payload.userId);
  if (!user) {
    socket.close(4001, 'User not found');
    return null;
  }
  return {
    user,
    sessionId: consumed.payload.sessionId,
  };
}

/**
 * Authenticates a connection from its one-time ticket. A refused socket is
 * closed with `4001`, and nothing is returned for it.
 */
async function admit(
  socket: WebSocket,
  query: unknown,
  deps: WsGatewayDeps,
): Promise<Admission | null> {
  const verified = await verifyScopedTicket(socket, query, deps, 'client');
  if (!verified) {
    return null;
  }
  const { user, sessionId } = verified;
  const executionTargetStatus = deps.cloudSandboxManager
    ? await deps.cloudSandboxManager.getExecutionTargetStatus(user.id)
    : undefined;
  return toAdmission(
    socket,
    user,
    sessionId,
    executionTargetStatus,
  );
}

/** The one-time ticket of a connection's query, or `''` without one. */
function ticketOf(query: unknown): string {
  const { ticket } = query as Record<string, unknown>;
  return typeof ticket === 'string' ? ticket : '';
}

/** The connection as the registry is to know it, with its opening frame. */
function toAdmission(
  socket: WebSocket,
  user: UserDto,
  sessionId: string,
  executionTargetStatus?: ExecutionTargetStatus,
): Admission {
  const connectionId = randomUUID();
  return {
    conn: {
      connectionId,
      userId: user.id,
      sessionId,
      socket,
    },
    ready: {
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
    },
  };
}

function parseFrame(raw: WebSocket.RawData): WsFrame | null {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  try {
    const parsed = WsFrameSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

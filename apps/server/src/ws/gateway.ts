import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import {
  BROWSER_LIVE_WS_MAX_PAYLOAD_BYTES,
  BROWSER_LIVE_WS_PATH,
  CLIENT_WS_MAX_PAYLOAD_BYTES,
  MACHINE_WS_MAX_PAYLOAD_BYTES,
  WsFrameSchema,
  type ExecutionTargetStatus,
  type ModelTierStatuses,
  type UserDto,
  type WsEventFrame,
  type WsFrame,
} from '@bots/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import type { WsTicketStore } from '../auth/ws-ticket-store.js';
import {
  sendError,
  sendFrame,
  WsConnectionRegistry,
  type ActiveConnection,
} from './connection.js';
import type { MachineCallCoordinator } from './machine-call-coordinator.js';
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
  machineCallCoordinator: MachineCallCoordinator;
  voiceSttEnabled?: boolean;
  modelTierStatuses?: ModelTierStatuses;
}

const WS_CLOSE_TERMINATE_GRACE_MS = 200;

function closeWss(wss: WebSocketServer): Promise<void> {
  for (const client of wss.clients) {
    client.close();
  }
  const forceTimer = setTimeout(() => {
    for (const client of wss.clients) {
      if (client.readyState !== client.CLOSED) {
        client.terminate();
      }
    }
  }, WS_CLOSE_TERMINATE_GRACE_MS);
  forceTimer.unref();

  return new Promise((resolve) => {
    wss.close(() => {
      clearTimeout(forceTimer);
      resolve();
    });
  });
}

function parseUpgradePath(req: IncomingMessage): {
  pathname: string;
  query: Record<string, string>;
} {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const query: Record<string, string> = {};
  for (const [k, v] of url.searchParams.entries()) {
    query[k] = v;
  }
  return { pathname: url.pathname, query };
}

async function handleClientSocket(
  socket: WebSocket,
  query: Record<string, string>,
  deps: WsGatewayDeps,
  requestDeps: RequestDeps,
): Promise<void> {
  // Buffer frames sent immediately after WS open while async DB admission is in flight.
  const earlyMessages: WebSocket.RawData[] = [];
  let earlyClosed = socket.readyState !== socket.OPEN;
  const onEarlyMessage = (raw: WebSocket.RawData) => {
    if (earlyMessages.length < 16) earlyMessages.push(raw);
  };
  const onEarlyClose = () => {
    earlyClosed = true;
  };
  socket.on('message', onEarlyMessage);
  socket.once('close', onEarlyClose);

  const admitted = await admit(socket, query, deps);
  socket.off('message', onEarlyMessage);
  socket.off('close', onEarlyClose);
  if (!admitted || earlyClosed || socket.readyState !== socket.OPEN) {
    return;
  }

  const { conn, ready } = admitted;
  deps.registry.register(conn);
  sendFrame(socket, ready);

  const onMessage = (raw: WebSocket.RawData) => {
    const frame = parseFrame(raw);
    if (frame?.type !== 'req') return;
    void handleReqFrame(frame, conn, requestDeps).catch(() => {
      sendError(conn.socket, frame.id, 'INTERNAL_ERROR', 'Internal server error');
    });
  };
  socket.on('message', onMessage);
  for (const raw of earlyMessages) {
    onMessage(raw);
  }

  socket.on('close', () => {
    deps.registry.unregister(conn);
  });
}

async function handleMachineSocket(
  socket: WebSocket,
  query: Record<string, string>,
  deps: WsGatewayDeps,
  machineRegistry: MachineRegistry,
): Promise<void> {
  const earlyMessages: WebSocket.RawData[] = [];
  let earlyClosed = false;
  const onEarlyMessage = (raw: WebSocket.RawData) => {
    if (earlyMessages.length < 16) earlyMessages.push(raw);
  };
  const onEarlyClose = () => {
    earlyClosed = true;
  };
  socket.on('message', onEarlyMessage);
  socket.once('close', onEarlyClose);

  const verified = await verifyScopedTicket(socket, query, deps, 'machine');
  socket.off('message', onEarlyMessage);
  socket.off('close', onEarlyClose);
  if (!verified || earlyClosed) return;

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
      machineCallCoordinator: deps.machineCallCoordinator,
      approvalCoordinator: deps.approvalCoordinator,
      executionTargetRouter: deps.executionTargetRouter,
      config: deps.machineGatewayConfig,
    },
    earlyMessages,
  );
}

async function handleBrowserLiveSocket(
  socket: WebSocket,
  query: Record<string, string>,
  deps: WsGatewayDeps,
): Promise<void> {
  const ticket = query.ticket ?? '';
  if (!ticket) {
    socket.close(4001, 'Missing WebSocket ticket');
    return;
  }

  const consumed = deps.wsTicketStore.consume(ticket, 'browser_live');
  if (!consumed.ok) {
    socket.close(4001, 'Invalid or expired WebSocket ticket');
    return;
  }

  if (!deps.browserLiveSessionManager) {
    socket.close(4004, 'Browser live view is not enabled');
    return;
  }

  const user = await deps.repository.findUserById(consumed.payload.userId);
  if (!user) {
    socket.close(4001, 'User not found');
    return;
  }

  await deps.browserLiveSessionManager.attachSocket(socket, consumed.payload);
}

export function registerWsGateway(
  app: FastifyInstance,
  deps: WsGatewayDeps,
): void {
  const machineRegistry = deps.machineRegistry ?? new MachineRegistry();
  const requestDeps: RequestDeps = { ...deps, machineRegistry };

  const clientWss = new WebSocketServer({
    noServer: true,
    maxPayload: CLIENT_WS_MAX_PAYLOAD_BYTES,
  });
  const machineWss = new WebSocketServer({
    noServer: true,
    maxPayload: MACHINE_WS_MAX_PAYLOAD_BYTES,
  });
  // Explicit binary-stream exception to ADR-0002 per ADR-0011.
  const browserLiveWss = new WebSocketServer({
    noServer: true,
    maxPayload: BROWSER_LIVE_WS_MAX_PAYLOAD_BYTES,
  });

  const onUpgrade = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void => {
    const { pathname, query } = parseUpgradePath(req);
    if (pathname === '/ws') {
      clientWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', () => undefined);
        void handleClientSocket(ws, query, deps, requestDeps);
      });
      return;
    }
    if (pathname === '/ws/machine') {
      machineWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', () => undefined);
        void handleMachineSocket(ws, query, deps, machineRegistry);
      });
      return;
    }
    if (pathname === BROWSER_LIVE_WS_PATH) {
      browserLiveWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', () => undefined);
        void handleBrowserLiveSocket(ws, query, deps);
      });
      return;
    }
    socket.destroy();
  };

  app.server.on('upgrade', onUpgrade);
  app.addHook('onClose', async () => {
    app.server.off('upgrade', onUpgrade);
    await Promise.all([
      closeWss(clientWss),
      closeWss(machineWss),
      closeWss(browserLiveWss),
    ]);
  });
}

interface VerifiedTicketIdentity {
  readonly user: UserDto;
  readonly sessionId: string;
  readonly routineWriteGuardEnabled?: boolean;
}

interface Admission {
  readonly conn: ActiveConnection;
  /** The first frame of the session, which tells the client who it is. */
  readonly ready: WsEventFrame;
}

async function verifyScopedTicket(
  socket: WebSocket,
  query: Record<string, string>,
  deps: Pick<WsGatewayDeps, 'wsTicketStore' | 'repository'>,
  expectedPurpose: 'client' | 'machine',
): Promise<VerifiedTicketIdentity | null> {
  const ticket = query.ticket ?? '';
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
    routineWriteGuardEnabled: user.routineWriteGuardEnabled,
  };
}

/**
 * Authenticates a connection from its one-time ticket. A refused socket is
 * closed with `4001`, and nothing is returned for it.
 */
async function admit(
  socket: WebSocket,
  query: Record<string, string>,
  deps: WsGatewayDeps,
): Promise<Admission | null> {
  const verified = await verifyScopedTicket(socket, query, deps, 'client');
  if (!verified) {
    return null;
  }
  const { user, sessionId } = verified;
  const routineWriteGuardEnabled =
    verified.routineWriteGuardEnabled ??
    (await deps.repository.getRoutineWriteGuardEnabled(user.id)) ??
    true;
  if (deps.executionTargetRouter) {
    const { status, cloudSandboxStatus } =
      await deps.executionTargetRouter.getStatusForUser(user.id);
    return toAdmission(socket, user, sessionId, {
      executionTargetStatus: status,
      cloudSandboxStatus,
      voiceSttEnabled: Boolean(deps.voiceSttEnabled),
      routineWriteGuardEnabled,
      modelTierStatuses: deps.modelTierStatuses,
    });
  }
  const executionTargetStatus = deps.cloudSandboxManager
    ? await deps.cloudSandboxManager.getExecutionTargetStatus(user.id)
    : undefined;
  return toAdmission(socket, user, sessionId, {
    executionTargetStatus,
    cloudSandboxStatus: executionTargetStatus,
    voiceSttEnabled: Boolean(deps.voiceSttEnabled),
    routineWriteGuardEnabled,
    modelTierStatuses: deps.modelTierStatuses,
  });
}

interface AdmissionPayloadOptions {
  readonly executionTargetStatus?: ExecutionTargetStatus;
  readonly cloudSandboxStatus?: ExecutionTargetStatus;
  readonly voiceSttEnabled?: boolean;
  readonly routineWriteGuardEnabled?: boolean;
  readonly modelTierStatuses?: ModelTierStatuses;
}

/** The connection as the registry is to know it, with its opening frame. */
function toAdmission(
  socket: WebSocket,
  user: UserDto,
  sessionId: string,
  options: AdmissionPayloadOptions = {},
): Admission {
  const {
    executionTargetStatus,
    cloudSandboxStatus,
    voiceSttEnabled,
    routineWriteGuardEnabled = true,
    modelTierStatuses,
  } = options;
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
        ...(cloudSandboxStatus ? { cloudSandboxStatus } : {}),
        ...(voiceSttEnabled !== undefined ? { voiceSttEnabled } : {}),
        routineWriteGuardEnabled,
        ...(modelTierStatuses ? { modelTierStatuses } : {}),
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

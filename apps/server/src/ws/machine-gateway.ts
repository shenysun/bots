import {
  MachineToolErrorCodeSchema,
  MachineToServerFrameSchema,
  type MachineHelloFrame,
  type MachineToServerFrame,
} from '@bots/protocol';
import type { WebSocket } from 'ws';
import { broadcastUserChannels } from '../channels/channel-broadcast.js';
import type { ApprovalCoordinator } from '../execution/approval-coordinator.js';
import type { ExecutionTargetRouter } from '../execution/execution-target-router.js';
import type { BotsRepository } from '../repositories/types.js';
import type { ActiveConnection, WsConnectionRegistry } from './connection.js';
import {
  sendMachineFrame,
  type MachineRegistry,
  type RegisteredMachineConnection,
} from './machine-registry.js';
import type { MachineCallCoordinator } from './machine-call-coordinator.js';

export const DEFAULT_MACHINE_HELLO_TIMEOUT_MS = 10_000;
export const DEFAULT_MACHINE_HEARTBEAT_INTERVAL_MS = 20_000;
export const DEFAULT_MACHINE_READ_TIMEOUT_MS = 45_000;
export const TOUCH_LAST_SEEN_THROTTLE_MS = 60_000;

export interface MachineGatewayConfig {
  readonly clock?: () => number;
  readonly helloTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly readTimeoutMs?: number;
}

export interface MachineConnectionDeps {
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly machineRegistry: MachineRegistry;
  readonly machineCallCoordinator: MachineCallCoordinator;
  readonly approvalCoordinator?: ApprovalCoordinator;
  readonly executionTargetRouter?: ExecutionTargetRouter;
  readonly config?: MachineGatewayConfig;
}

interface MachineSocketState {
  readonly socket: WebSocket;
  readonly conn: ActiveConnection;
  readonly deps: MachineConnectionDeps;
  readonly now: () => number;
  readonly heartbeatIntervalMs: number;
  readonly readTimeoutMs: number;
  registered: RegisteredMachineConnection | null;
  lastActivityAt: number;
  lastTouchAt: number;
  closed: boolean;
  helloTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  readCheckTimer: ReturnType<typeof setInterval> | null;
  messageChain: Promise<void>;
}

export async function deleteDesktopHostAndDetectBindings(
  repository: BotsRepository,
  userId: string,
  machineId: string,
): Promise<{ deleted: boolean; hadPinnedBinding: boolean }> {
  const bindings = await repository.channels.listBindingsByUserId(userId);
  const hadPinnedBinding = bindings.some(
    (b) => b.preferredMachineId === machineId,
  );
  const deleted = await repository.deleteDesktopHost(userId, machineId);
  return { deleted, hadPinnedBinding };
}

export async function broadcastMachinesUpdated(
  userId: string,
  repository: BotsRepository,
  machineRegistry: MachineRegistry,
  registry: WsConnectionRegistry,
): Promise<void> {
  const records = await repository.listDesktopHostsByUserId(userId);
  const machines = machineRegistry.listDtos(records);
  registry.broadcastToUser(userId, 'machines.updated', { machines });
}

function normalizeInboundMachineFrame(rawJson: unknown): unknown {
  if (
    typeof rawJson !== 'object' ||
    rawJson === null ||
    Array.isArray(rawJson)
  ) {
    return rawJson;
  }
  const frame = rawJson as Record<string, unknown>;
  if (
    frame.type !== 'machine.call.result' ||
    frame.ok !== false ||
    typeof frame.error !== 'object' ||
    frame.error === null ||
    Array.isArray(frame.error)
  ) {
    return rawJson;
  }
  const error = frame.error as Record<string, unknown>;
  if (
    typeof error.code === 'string' &&
    error.code.trim().length > 0 &&
    !MachineToolErrorCodeSchema.safeParse(error.code).success
  ) {
    return {
      ...frame,
      error: {
        ...error,
        code: 'EXECUTION_ERROR',
      },
    };
  }
  return rawJson;
}

export function parseMachineFrame(
  raw: WebSocket.RawData | string,
): MachineToServerFrame | null {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  try {
    const rawJson: unknown = JSON.parse(text);
    const parsed = MachineToServerFrameSchema.safeParse(
      normalizeInboundMachineFrame(rawJson),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function safeCloseSocket(
  socket: WebSocket,
  code: number,
  reason: string,
): void {
  try {
    socket.close(code, reason);
  } catch {
    // Ignore close errors
  }
}

function cleanupTimers(state: MachineSocketState): void {
  if (state.helloTimer !== null) {
    clearTimeout(state.helloTimer);
    state.helloTimer = null;
  }
  if (state.heartbeatTimer !== null) {
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
  }
  if (state.readCheckTimer !== null) {
    clearInterval(state.readCheckTimer);
    state.readCheckTimer = null;
  }
}

function startHeartbeatLoop(state: MachineSocketState): void {
  if (state.heartbeatIntervalMs > 0) {
    state.heartbeatTimer = setInterval(() => {
      if (!state.closed && state.socket.readyState === state.socket.OPEN) {
        sendMachineFrame(state.socket, {
          type: 'machine.ping',
          ts: state.now(),
        });
      }
    }, state.heartbeatIntervalMs);
  }

  if (state.readTimeoutMs > 0) {
    const checkIntervalMs = Math.max(
      10,
      Math.min(5_000, Math.floor(state.readTimeoutMs / 3)),
    );
    state.readCheckTimer = setInterval(() => {
      if (!state.closed && state.now() - state.lastActivityAt >= state.readTimeoutMs) {
        cleanupTimers(state);
        safeCloseSocket(state.socket, 4000, 'Machine heartbeat timeout');
      }
    }, checkIntervalMs);
  }
}

function registerHelloConnection(
  state: MachineSocketState,
  frame: MachineHelloFrame,
): RegisteredMachineConnection {
  const { connection, superseded } = state.deps.machineRegistry.register({
    userId: state.conn.userId,
    machineId: frame.machineId,
    sessionId: state.conn.sessionId,
    connectionId: state.conn.connectionId,
    socket: state.socket,
    defaultCwd: frame.defaultCwd,
    supportsSecretInjection: frame.supportsSecretInjection === true,
    capabilities: frame.capabilities,
    now: state.now(),
  });
  if (superseded) {
    state.deps.machineCallCoordinator.abortMachineCalls(
      state.conn.userId,
      frame.machineId,
      {
        reason: 'Machine connection superseded by newer connection',
        sendCancel: false,
        generation: superseded.generation,
      },
    );
    state.deps.approvalCoordinator?.invalidateMachine(
      state.conn.userId,
      frame.machineId,
      'Machine connection superseded by newer connection',
      { clearExemptions: false },
    );
  }
  state.registered = connection;
  state.lastTouchAt = state.now();
  return connection;
}

async function handleHello(
  state: MachineSocketState,
  frame: MachineHelloFrame,
): Promise<void> {
  if (state.helloTimer !== null) {
    clearTimeout(state.helloTimer);
    state.helloTimer = null;
  }
  if (state.closed || state.socket.readyState !== state.socket.OPEN) {
    return;
  }

  const helloSeq = state.deps.machineRegistry.beginHello(
    state.conn.userId,
    frame.machineId,
  );

  await state.deps.machineRegistry.waitForRelease(
    state.conn.userId,
    frame.machineId,
  );
  if (state.closed || state.socket.readyState !== state.socket.OPEN) {
    return;
  }

  const revokeEpochBefore = state.deps.machineRegistry.getRevokeEpoch(
    state.conn.userId,
    frame.machineId,
  );

  const record = await state.deps.repository.upsertDesktopHost({
    userId: state.conn.userId,
    machineId: frame.machineId,
    label: frame.label,
    platform: frame.platform,
    arch: frame.arch,
    appVersion: frame.appVersion,
  });
  if (
    state.deps.machineRegistry.isReleasing(
      state.conn.userId,
      frame.machineId,
    ) ||
    state.deps.machineRegistry.getRevokeEpoch(
      state.conn.userId,
      frame.machineId,
    ) !== revokeEpochBefore
  ) {
    await state.deps.machineRegistry.waitForRelease(
      state.conn.userId,
      frame.machineId,
    );
    if (
      state.deps.machineRegistry.canCleanupAbortedHello(
        state.conn.userId,
        frame.machineId,
        helloSeq,
      )
    ) {
      const { deleted, hadPinnedBinding } =
        await deleteDesktopHostAndDetectBindings(
          state.deps.repository,
          state.conn.userId,
          frame.machineId,
        );
      if (deleted) {
        await broadcastMachinesUpdated(
          state.conn.userId,
          state.deps.repository,
          state.deps.machineRegistry,
          state.deps.registry,
        );
        if (hadPinnedBinding) {
          await broadcastUserChannels(
            state.deps.repository,
            state.deps.registry,
            state.conn.userId,
          );
        }
        await state.deps.executionTargetRouter?.broadcastStatus(
          state.conn.userId,
        );
      }
    }
    safeCloseSocket(state.socket, 4001, 'Desktop host removed');
    return;
  }
  if (state.closed || state.socket.readyState !== state.socket.OPEN) {
    return;
  }

  const connection = registerHelloConnection(state, frame);
  sendMachineFrame(state.socket, {
    type: 'machine.hello.ack',
    machine: state.deps.machineRegistry.toDto(record),
    generation: connection.generation,
  });

  await broadcastMachinesUpdated(
    state.conn.userId,
    state.deps.repository,
    state.deps.machineRegistry,
    state.deps.registry,
  );
  await state.deps.executionTargetRouter?.broadcastStatus(state.conn.userId);
  startHeartbeatLoop(state);
}

async function handleRemoteUseSet(
  state: MachineSocketState,
  active: RegisteredMachineConnection,
  enabled: boolean,
): Promise<void> {
  const updated = await state.deps.repository.updateDesktopHostRemoteUse(
    active.userId,
    active.machineId,
    enabled,
  );
  if (!updated) {
    return;
  }
  sendMachineFrame(state.socket, {
    type: 'machine.remoteUse.updated',
    machineId: active.machineId,
    remoteUseEnabled: updated.remoteUseEnabled,
  });
  if (!updated.remoteUseEnabled) {
    state.deps.machineCallCoordinator.abortMachineCalls(
      active.userId,
      active.machineId,
      {
        reason: 'Remote use disabled on desktop host',
        sendCancel: true,
        generation: active.generation,
      },
    );
    state.deps.approvalCoordinator?.invalidateMachine(
      active.userId,
      active.machineId,
      'Remote use disabled on desktop host',
    );
  }
  await broadcastMachinesUpdated(
    active.userId,
    state.deps.repository,
    state.deps.machineRegistry,
    state.deps.registry,
  );
  await state.deps.executionTargetRouter?.broadcastStatus(active.userId);
}

function maybeTouchLastSeen(
  state: MachineSocketState,
  active: RegisteredMachineConnection,
): void {
  const currentNow = state.now();
  if (currentNow - state.lastTouchAt < TOUCH_LAST_SEEN_THROTTLE_MS) {
    return;
  }
  state.lastTouchAt = currentNow;
  void state.deps.repository
    .touchDesktopHostLastSeen(active.userId, active.machineId)
    .catch((err) => {
      console.error('Failed to touch desktop host lastSeenAt:', err);
    });
}

async function processFrame(
  state: MachineSocketState,
  frame: MachineToServerFrame,
): Promise<void> {
  if (state.closed) {
    return;
  }
  if (!state.registered) {
    if (frame.type !== 'machine.hello') {
      cleanupTimers(state);
      safeCloseSocket(state.socket, 4002, 'Expected machine.hello as first frame');
      return;
    }
    await handleHello(state, frame);
    return;
  }

  state.deps.machineRegistry.touchActivity(
    state.registered.userId,
    state.registered.machineId,
    state.now(),
  );

  if (frame.type === 'machine.pong') {
    maybeTouchLastSeen(state, state.registered);
  } else if (frame.type === 'machine.remoteUse.set') {
    await handleRemoteUseSet(state, state.registered, frame.enabled);
  } else if (frame.type === 'machine.call.result') {
    state.deps.machineCallCoordinator.handleCallResult(state.registered, frame);
  }
}

function handleInboundRaw(
  state: MachineSocketState,
  raw: WebSocket.RawData,
): void {
  const frame = parseMachineFrame(raw);
  if (!frame) {
    if (!state.registered) {
      cleanupTimers(state);
      safeCloseSocket(state.socket, 4002, 'Invalid machine hello frame');
    }
    return;
  }

  state.lastActivityAt = state.now();
  state.messageChain = state.messageChain
    .then(() => processFrame(state, frame))
    .catch((err) => {
      console.error('Machine bridge inbound processing failed:', err);
      if (!state.closed) {
        cleanupTimers(state);
        safeCloseSocket(state.socket, 1011, 'Internal machine bridge error');
      }
    });
}

function handleSocketClose(state: MachineSocketState): void {
  state.closed = true;
  cleanupTimers(state);
  state.deps.registry.unregister(state.conn);
  if (!state.registered) {
    return;
  }
  const active = state.registered;
  state.deps.machineCallCoordinator.abortMachineCalls(
    active.userId,
    active.machineId,
    {
      reason: 'Machine bridge disconnected',
      sendCancel: false,
      generation: active.generation,
    },
  );
  const removed = state.deps.machineRegistry.unregisterIfMatch(
    active.userId,
    active.machineId,
    state.socket,
    active.generation,
  );
  if (!removed) {
    return;
  }
  state.deps.approvalCoordinator?.invalidateMachine(
    active.userId,
    active.machineId,
    'Machine bridge disconnected',
    { clearExemptions: false },
  );
  void state.deps.repository
    .touchDesktopHostLastSeen(active.userId, active.machineId)
    .then(async () => {
      await broadcastMachinesUpdated(
        active.userId,
        state.deps.repository,
        state.deps.machineRegistry,
        state.deps.registry,
      );
      await state.deps.executionTargetRouter?.broadcastStatus(active.userId);
    })
    .catch((err) => {
      console.error('Failed to broadcast machine disconnect:', err);
    });
}

export function attachMachineSocket(
  socket: WebSocket,
  conn: ActiveConnection,
  deps: MachineConnectionDeps,
  earlyMessages: readonly WebSocket.RawData[] = [],
): void {
  const now = deps.config?.clock ?? Date.now;
  const helloTimeoutMs =
    deps.config?.helloTimeoutMs ?? DEFAULT_MACHINE_HELLO_TIMEOUT_MS;
  const state: MachineSocketState = {
    socket,
    conn,
    deps,
    now,
    heartbeatIntervalMs:
      deps.config?.heartbeatIntervalMs ?? DEFAULT_MACHINE_HEARTBEAT_INTERVAL_MS,
    readTimeoutMs:
      deps.config?.readTimeoutMs ?? DEFAULT_MACHINE_READ_TIMEOUT_MS,
    registered: null,
    lastActivityAt: now(),
    lastTouchAt: 0,
    closed: false,
    helloTimer: null,
    heartbeatTimer: null,
    readCheckTimer: null,
    messageChain: Promise.resolve(),
  };

  if (helloTimeoutMs > 0) {
    state.helloTimer = setTimeout(() => {
      if (!state.registered && !state.closed) {
        safeCloseSocket(socket, 4002, 'Machine hello timeout');
      }
    }, helloTimeoutMs);
  }

  socket.on('message', (raw) => handleInboundRaw(state, raw));
  for (const raw of earlyMessages) {
    handleInboundRaw(state, raw);
  }
  socket.on('close', () => handleSocketClose(state));
}

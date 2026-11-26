import {
  resolveExecutionTargetStatus,
  type BotDto,
  type DesktopHostDto,
  type ExecutionTargetStatus,
  type ThreadDto,
  type UserDto,
} from '@bots/protocol';
import type { PlatformBridge } from './platform-bridge.js';
import type { RunSyncState } from './run-events.js';
import type { WsConnectionStatus } from './ws-client.js';

export type AuthStatus = 'unknown' | 'authenticated' | 'unauthenticated';

export interface ClientState extends RunSyncState {
  authStatus: AuthStatus;
  user: UserDto | null;
  wsStatus: WsConnectionStatus;
  bots: BotDto[];
  selectedBotId: string | null;
  threadsByBotId: Record<string, ThreadDto[]>;
  selectedThreadId: string | null;
  isLoadingAuth: boolean;
  isLoadingWorkspace: boolean;
  authError: string | null;
  devLoginEnabled: boolean;
  cloudSandboxStatus: ExecutionTargetStatus;
  executionTargetStatus: ExecutionTargetStatus;
  machines: DesktopHostDto[];
}

export interface BotsClientOptions {
  baseUrl: string;
  wsUrl: string;
  bridge?: PlatformBridge;
  heartbeatIntervalMs?: number;
  requestTimeoutMs?: number;
  baseReconnectDelayMs?: number;
}

export const DEFAULT_EXECUTION_TARGET_STATUS: ExecutionTargetStatus = {
  kind: 'cloud_sandbox',
  status: 'uninitialized',
  label: 'Personal Cloud Sandbox',
};

export const INITIAL_CLIENT_STATE: ClientState = {
  authStatus: 'unknown',
  user: null,
  wsStatus: 'disconnected',
  bots: [],
  selectedBotId: null,
  threadsByBotId: {},
  selectedThreadId: null,
  messagesByThreadId: {},
  activeRunByThreadId: {},
  chatErrorByThreadId: {},
  isLoadingAuth: false,
  isLoadingWorkspace: false,
  authError: null,
  devLoginEnabled: false,
  cloudSandboxStatus: DEFAULT_EXECUTION_TARGET_STATUS,
  executionTargetStatus: DEFAULT_EXECUTION_TARGET_STATUS,
  machines: [],
};

export function reduceBotCreated(
  state: ClientState,
  payload: { bot: BotDto; initialThread: ThreadDto },
): Partial<ClientState> {
  const exists = state.bots.some((b) => b.id === payload.bot.id);
  const nextBots = exists
    ? state.bots.map((b) => (b.id === payload.bot.id ? payload.bot : b))
    : [...state.bots, payload.bot];
  const existingThreads = state.threadsByBotId[payload.bot.id] ?? [];
  const hasInitialThread = existingThreads.some(
    (t) => t.id === payload.initialThread.id,
  );
  return {
    bots: nextBots,
    threadsByBotId: {
      ...state.threadsByBotId,
      [payload.bot.id]: hasInitialThread
        ? existingThreads
        : [payload.initialThread, ...existingThreads],
    },
  };
}

export function reduceBotDeleted(
  state: ClientState,
  botId: string,
): {
  patch: Partial<ClientState>;
  botIdToLoadThreads: string | null;
} {
  const nextBots = state.bots.filter((b) => b.id !== botId);
  const { [botId]: _removedThreads, ...restThreadsByBot } =
    state.threadsByBotId;
  const wasSelected = state.selectedBotId === botId;
  const nextSelectedBotId = wasSelected
    ? (nextBots.find((b) => b.isDefault)?.id ?? nextBots[0]?.id ?? null)
    : state.selectedBotId;
  const nextThreads = nextSelectedBotId
    ? (restThreadsByBot[nextSelectedBotId] ?? [])
    : [];
  const nextSelectedThreadId = wasSelected
    ? (nextThreads[0]?.id ?? null)
    : state.selectedThreadId;

  return {
    patch: {
      bots: nextBots,
      threadsByBotId: restThreadsByBot,
      selectedBotId: nextSelectedBotId,
      selectedThreadId: nextSelectedThreadId,
    },
    botIdToLoadThreads:
      wasSelected && nextSelectedBotId && !restThreadsByBot[nextSelectedBotId]
        ? nextSelectedBotId
        : null,
  };
}

export function reduceBotsList(
  state: ClientState,
  bots: BotDto[],
): Partial<ClientState> {
  const currentSelected = state.selectedBotId;
  const stillExists =
    currentSelected !== null && bots.some((b) => b.id === currentSelected);
  const nextSelectedBotId = stillExists
    ? currentSelected
    : (bots.find((b) => b.isDefault)?.id ?? bots[0]?.id ?? null);
  return {
    bots,
    selectedBotId: nextSelectedBotId,
  };
}

/**
 * The Thread to select once a Bot's Threads change: the selected one if it is
 * still among them, else the first.
 */
export function nextThreadIdOf(
  state: ClientState,
  botId: string,
  threads: readonly ThreadDto[],
): string | null {
  const { selectedThreadId } = state;
  if (state.selectedBotId !== botId) {
    return selectedThreadId;
  }
  return threads.some((t) => t.id === selectedThreadId)
    ? selectedThreadId
    : (threads[0]?.id ?? null);
}

export function reduceMachineUpserted(
  machines: readonly DesktopHostDto[],
  machine: DesktopHostDto,
): DesktopHostDto[] {
  const exists = machines.some((m) => m.machineId === machine.machineId);
  return exists
    ? machines.map((m) => (m.machineId === machine.machineId ? machine : m))
    : [machine, ...machines];
}

export function resolveClientExecutionTargetStatus(
  state: Pick<
    ClientState,
    'bots' | 'selectedBotId' | 'machines' | 'cloudSandboxStatus' | 'executionTargetStatus'
  >,
  machinesLoaded: boolean,
): ExecutionTargetStatus {
  const selectedBot =
    state.bots.find((b) => b.id === state.selectedBotId) ??
    state.bots.find((b) => b.isDefault) ??
    state.bots[0] ??
    null;
  if (!selectedBot) {
    return state.executionTargetStatus;
  }
  if (!machinesLoaded) {
    if (selectedBot.targetPreference === 'cloud_only') {
      return state.cloudSandboxStatus;
    }
    if (selectedBot.targetPreference === 'auto') {
      return state.executionTargetStatus.kind === 'desktop_host' &&
        state.executionTargetStatus.status === 'connected'
        ? state.executionTargetStatus
        : state.cloudSandboxStatus;
    }
    if (state.executionTargetStatus.kind === 'desktop_host') {
      return state.executionTargetStatus;
    }
  }
  return resolveExecutionTargetStatus({
    targetPreference: selectedBot.targetPreference,
    cloudSandboxStatus: state.cloudSandboxStatus,
    machines: state.machines,
  });
}

export function reduceConnectionReadyExecution(
  state: ClientState,
  payload: {
    executionTargetStatus?: ExecutionTargetStatus;
    cloudSandboxStatus?: ExecutionTargetStatus;
  },
): Partial<ClientState> | null {
  if (!payload.executionTargetStatus && !payload.cloudSandboxStatus) {
    return null;
  }
  const cloudSandboxStatus =
    payload.cloudSandboxStatus ??
    (payload.executionTargetStatus?.kind === 'cloud_sandbox'
      ? payload.executionTargetStatus
      : state.cloudSandboxStatus);
  return {
    cloudSandboxStatus,
    executionTargetStatus:
      payload.executionTargetStatus ?? state.executionTargetStatus,
  };
}

export function reduceExecutionTargetUpdated(
  state: ClientState,
  payload: {
    status: ExecutionTargetStatus;
    cloudSandboxStatus?: ExecutionTargetStatus;
  },
): Partial<ClientState> {
  const cloudSandboxStatus =
    payload.cloudSandboxStatus ??
    (payload.status.kind === 'cloud_sandbox'
      ? payload.status
      : state.cloudSandboxStatus);
  return {
    cloudSandboxStatus,
    executionTargetStatus: payload.status,
  };
}

export function applyClientStatePatch(
  state: ClientState,
  patch: Partial<ClientState>,
  machinesLoaded: boolean,
): ClientState {
  const merged: ClientState = {
    ...state,
    ...patch,
  };
  const shouldResolveTarget =
    'bots' in patch ||
    'selectedBotId' in patch ||
    'machines' in patch ||
    'cloudSandboxStatus' in patch ||
    'executionTargetStatus' in patch;
  if (!shouldResolveTarget) {
    return merged;
  }
  const nextStatus = resolveClientExecutionTargetStatus(merged, machinesLoaded);
  return nextStatus === merged.executionTargetStatus
    ? merged
    : { ...merged, executionTargetStatus: nextStatus };
}

export function createUnauthenticatedStatePatch(): Partial<ClientState> {
  return {
    authStatus: 'unauthenticated',
    user: null,
    wsStatus: 'disconnected',
    bots: [],
    selectedBotId: null,
    threadsByBotId: {},
    selectedThreadId: null,
    messagesByThreadId: {},
    activeRunByThreadId: {},
    chatErrorByThreadId: {},
    isLoadingAuth: false,
    isLoadingWorkspace: false,
    authError: null,
    cloudSandboxStatus: DEFAULT_EXECUTION_TARGET_STATUS,
    executionTargetStatus: DEFAULT_EXECUTION_TARGET_STATUS,
    machines: [],
  };
}


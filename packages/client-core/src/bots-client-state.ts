import type {
  BotDto,
  DesktopHostDto,
  ExecutionTargetStatus,
  ThreadDto,
  UserDto,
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
    executionTargetStatus: DEFAULT_EXECUTION_TARGET_STATUS,
    machines: [],
  };
}


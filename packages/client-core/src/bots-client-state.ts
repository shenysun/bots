import type {
  BotDto,
  ExecutionTargetStatus,
  ThreadDto,
  ThreadMessageDto,
  ToolCallProjection,
  UserDto,
} from '@bots/protocol';
import type { PlatformBridge } from './platform-bridge.js';
import type { WsConnectionStatus } from './ws-client.js';

export type AuthStatus = 'unknown' | 'authenticated' | 'unauthenticated';

export interface ActiveThreadRun {
  runId: string;
  status: 'thinking' | 'streaming';
  thinking: string;
  content: string;
  toolCalls: ToolCallProjection[];
}

export interface ClientState {
  authStatus: AuthStatus;
  user: UserDto | null;
  wsStatus: WsConnectionStatus;
  bots: BotDto[];
  selectedBotId: string | null;
  threadsByBotId: Record<string, ThreadDto[]>;
  selectedThreadId: string | null;
  messagesByThreadId: Record<string, ThreadMessageDto[]>;
  activeRunByThreadId: Record<string, ActiveThreadRun | undefined>;
  chatErrorByThreadId: Record<string, string | null | undefined>;
  isLoadingAuth: boolean;
  isLoadingWorkspace: boolean;
  authError: string | null;
  devLoginEnabled: boolean;
  executionTargetStatus: ExecutionTargetStatus;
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
  label: 'Cloud Sandbox · On-Demand',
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
};

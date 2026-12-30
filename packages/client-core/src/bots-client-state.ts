import {
  resolveExecutionTargetStatus,
  type ActivityItem,
  type ArtifactDetailDto,
  type ArtifactStateDto,
  type ArtifactSummaryDto,
  type ArtifactsUpdatedPayload,
  type AttentionItem,
  type BotDto,
  type ConnectorsOAuthCompletedPayload,
  type ConnectorsSetupRequestedPayload,
  type DesktopHostDto,
  type DigestSettingsDto,
  type ExecutionSecretDto,
  type ExecutionTargetStatus,
  type ExternalChannelDto,
  type GroupDto,
  type McpConnectorDto,
  type MemoryDto,
  type ModelTierStatuses,
  type OAuthConfiguredProvider,
  type PushCapability,
  type RoutineDigestDto,
  type RoutineDto,
  type SkillDto,
  type UserDto,
} from '@bots/protocol';
import type { RotatedRoutineWebhookSecret } from './bots-client-routines.js';
import type { PlatformBridge } from './platform-bridge.js';
import { omitKeys, type RunSyncState } from './run-events.js';
import type { WsConnectionStatus } from './ws-client.js';

export type AuthStatus = 'unknown' | 'authenticated' | 'unauthenticated';

export interface ClientState extends RunSyncState {
  authStatus: AuthStatus;
  user: UserDto | null;
  wsStatus: WsConnectionStatus;
  bots: BotDto[];
  groups: GroupDto[];
  selectedSessionId: string | null;
  isLoadingAuth: boolean;
  isLoadingWorkspace: boolean;
  authError: string | null;
  devLoginEnabled: boolean;
  voiceSttEnabled: boolean;
  modelTierStatuses: ModelTierStatuses | null;
  cloudSandboxStatus: ExecutionTargetStatus;
  executionTargetStatus: ExecutionTargetStatus;
  machines: DesktopHostDto[];
  channels: readonly ExternalChannelDto[];
  connectors: McpConnectorDto[];
  oauthProvidersConfigured: OAuthConfiguredProvider[];
  secrets: ExecutionSecretDto[];
  skills: SkillDto[];
  routines: RoutineDto[];
  routineWriteGuardEnabled: boolean;
  rotatedRoutineWebhook: RotatedRoutineWebhookSecret | null;
  attentionItems: AttentionItem[];
  activityItems: ActivityItem[];
  routineDigest: RoutineDigestDto | null;
  digestSettings: DigestSettingsDto | null;
  pushCapability: PushCapability;
  userMemories: MemoryDto[];
  botMemoriesByBotId: Record<string, MemoryDto[]>;
  artifacts: ArtifactSummaryDto[];
  artifactRevisionsByKey: Record<string, ArtifactDetailDto>;
  artifactStatesById: Record<string, ArtifactStateDto>;
  lastArtifactUpdatedEvent: ArtifactsUpdatedPayload | null;
  pendingConnectorSetup: ConnectorsSetupRequestedPayload | null;
  lastConnectorOAuthResult: ConnectorsOAuthCompletedPayload | null;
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

export const DEFAULT_PUSH_CAPABILITY: PushCapability = {
  configured: false,
  vapidPublicKey: null,
  subscribed: false,
  subscriptionCount: 0,
};

export const INITIAL_CLIENT_STATE: ClientState = {
  authStatus: 'unknown',
  user: null,
  wsStatus: 'disconnected',
  bots: [],
  groups: [],
  selectedSessionId: null,
  messagesBySessionId: {},
  activeRunBySessionId: {},
  pendingMessageBySessionId: {},
  chatErrorBySessionId: {},
  isLoadingAuth: false,
  isLoadingWorkspace: false,
  authError: null,
  devLoginEnabled: false,
  voiceSttEnabled: false,
  modelTierStatuses: null,
  cloudSandboxStatus: DEFAULT_EXECUTION_TARGET_STATUS,
  executionTargetStatus: DEFAULT_EXECUTION_TARGET_STATUS,
  machines: [],
  channels: [],
  connectors: [],
  oauthProvidersConfigured: [],
  secrets: [],
  skills: [],
  routines: [],
  routineWriteGuardEnabled: true,
  rotatedRoutineWebhook: null,
  attentionItems: [],
  activityItems: [],
  routineDigest: null,
  digestSettings: null,
  pushCapability: DEFAULT_PUSH_CAPABILITY,
  userMemories: [],
  botMemoriesByBotId: {},
  artifacts: [],
  artifactRevisionsByKey: {},
  artifactStatesById: {},
  lastArtifactUpdatedEvent: null,
  pendingConnectorSetup: null,
  lastConnectorOAuthResult: null,
};

export function reduceBotCreated(
  state: ClientState,
  payload: { bot: BotDto },
): Partial<ClientState> {
  const exists = state.bots.some((b) => b.id === payload.bot.id);
  const nextBots = exists
    ? state.bots.map((b) => (b.id === payload.bot.id ? payload.bot : b))
    : [...state.bots, payload.bot];
  return { bots: nextBots };
}

export function pickPreferredSessionId(
  bots: readonly BotDto[],
  groups: readonly GroupDto[],
): string | null {
  return (
    bots.find((b) => b.isDefault && !b.archivedAt)?.id ??
    bots.find((b) => !b.archivedAt)?.id ??
    groups.find((g) => !g.archivedAt)?.id ??
    bots.find((b) => b.isDefault)?.id ??
    bots[0]?.id ??
    groups[0]?.id ??
    null
  );
}

export function reduceBotDeleted(
  state: ClientState,
  botId: string,
): {
  patch: Partial<ClientState>;
  sessionIdToLoad: string | null;
} {
  const nextBots = state.bots.filter((b) => b.id !== botId);
  const wasSelected = state.selectedSessionId === botId;
  const nextSelectedSessionId = wasSelected
    ? pickPreferredSessionId(nextBots, state.groups)
    : state.selectedSessionId;

  return {
    patch: {
      bots: nextBots,
      skills: state.skills.map((skill) =>
        skill.mountedBotIds.includes(botId)
          ? {
              ...skill,
              mountedBotIds: skill.mountedBotIds.filter((id) => id !== botId),
            }
          : skill,
      ),
      selectedSessionId: nextSelectedSessionId,
      messagesBySessionId: omitKeys(state.messagesBySessionId, [botId]),
      activeRunBySessionId: omitKeys(state.activeRunBySessionId, [botId]),
      pendingMessageBySessionId: omitKeys(state.pendingMessageBySessionId, [
        botId,
      ]),
      chatErrorBySessionId: omitKeys(state.chatErrorBySessionId, [botId]),
      botMemoriesByBotId: omitKeys(state.botMemoriesByBotId, [botId]),
    },
    sessionIdToLoad: wasSelected ? nextSelectedSessionId : null,
  };
}

export function reduceBotsList(
  state: ClientState,
  bots: BotDto[],
): Partial<ClientState> {
  const currentSelected = state.selectedSessionId;
  const stillExists =
    currentSelected !== null &&
    (bots.some((b) => b.id === currentSelected) ||
      state.groups.some((g) => g.id === currentSelected));
  const nextSelectedSessionId = stillExists
    ? currentSelected
    : pickPreferredSessionId(bots, state.groups);
  return {
    bots,
    selectedSessionId: nextSelectedSessionId,
  };
}

export function reduceBotsMerged(
  state: ClientState,
  incoming: readonly BotDto[],
): Partial<ClientState> {
  if (incoming.length === 0) {
    return {};
  }
  const byId = new Map<string, BotDto>();
  for (const bot of incoming) {
    byId.set(bot.id, bot);
  }
  const seen = new Set<string>();
  const nextBots = state.bots.map((existing) => {
    const updated = byId.get(existing.id);
    if (updated) {
      seen.add(existing.id);
      return updated;
    }
    return existing;
  });
  for (const bot of incoming) {
    if (!seen.has(bot.id)) {
      nextBots.push(bot);
    }
  }
  return reduceBotsList(state, nextBots);
}

export function reduceGroupsList(
  state: ClientState,
  groups: GroupDto[],
): Partial<ClientState> {
  const currentSelected = state.selectedSessionId;
  const stillExists =
    currentSelected !== null &&
    (state.bots.some((b) => b.id === currentSelected) ||
      groups.some((g) => g.id === currentSelected));
  const nextSelectedSessionId = stillExists
    ? currentSelected
    : pickPreferredSessionId(state.bots, groups);
  return {
    groups,
    selectedSessionId: nextSelectedSessionId,
  };
}

export function reduceGroupUpserted(
  state: ClientState,
  group: GroupDto,
): Partial<ClientState> {
  const exists = state.groups.some((g) => g.id === group.id);
  const nextGroups = exists
    ? state.groups.map((g) => (g.id === group.id ? group : g))
    : [...state.groups, group];
  return { groups: nextGroups };
}

export function reduceGroupDeleted(
  state: ClientState,
  groupId: string,
): {
  patch: Partial<ClientState>;
  sessionIdToLoad: string | null;
} {
  const nextGroups = state.groups.filter((g) => g.id !== groupId);
  const wasSelected = state.selectedSessionId === groupId;
  const nextSelectedSessionId = wasSelected
    ? pickPreferredSessionId(state.bots, nextGroups)
    : state.selectedSessionId;

  return {
    patch: {
      groups: nextGroups,
      selectedSessionId: nextSelectedSessionId,
      messagesBySessionId: omitKeys(state.messagesBySessionId, [groupId]),
      activeRunBySessionId: omitKeys(state.activeRunBySessionId, [groupId]),
      pendingMessageBySessionId: omitKeys(state.pendingMessageBySessionId, [
        groupId,
      ]),
      chatErrorBySessionId: omitKeys(state.chatErrorBySessionId, [groupId]),
    },
    sessionIdToLoad: wasSelected ? nextSelectedSessionId : null,
  };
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
    'bots' | 'selectedSessionId' | 'machines' | 'cloudSandboxStatus' | 'executionTargetStatus'
  >,
  machinesLoaded: boolean,
): ExecutionTargetStatus {
  const selectedBot =
    state.bots.find((b) => b.id === state.selectedSessionId) ??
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
    preferredMachineId: selectedBot.preferredMachineId ?? null,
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
    'selectedSessionId' in patch ||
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
    groups: [],
    selectedSessionId: null,
    messagesBySessionId: {},
    activeRunBySessionId: {},
    pendingMessageBySessionId: {},
    chatErrorBySessionId: {},
    isLoadingAuth: false,
    isLoadingWorkspace: false,
    authError: null,
    voiceSttEnabled: false,
    modelTierStatuses: null,
    cloudSandboxStatus: DEFAULT_EXECUTION_TARGET_STATUS,
    executionTargetStatus: DEFAULT_EXECUTION_TARGET_STATUS,
    machines: [],
    channels: [],
    connectors: [],
    oauthProvidersConfigured: [],
    secrets: [],
    skills: [],
    routines: [],
    routineWriteGuardEnabled: true,
    rotatedRoutineWebhook: null,
    attentionItems: [],
    activityItems: [],
    routineDigest: null,
    digestSettings: null,
    pushCapability: DEFAULT_PUSH_CAPABILITY,
    userMemories: [],
    botMemoriesByBotId: {},
    artifacts: [],
    artifactRevisionsByKey: {},
    artifactStatesById: {},
    lastArtifactUpdatedEvent: null,
    pendingConnectorSetup: null,
  };
}

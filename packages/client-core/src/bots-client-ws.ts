import type { ChatRunEventName } from '@bots/protocol';
import {
  notifyFailedActivityItem,
  notifyNewAttentionItems,
  reduceActivityUpdated,
  reduceAttentionUpdated,
} from './bots-client-activity.js';
import {
  reduceArtifactDeleted,
  reduceArtifactStateUpdated,
  reduceArtifactUpdated,
} from './bots-client-artifacts.js';
import { reduceChannelsUpdated } from './bots-client-channels.js';
import { reduceDigestSettings } from './bots-client-digest.js';
import { handleMemoriesUpdatedBroadcast } from './bots-client-memories.js';
import { reduceSecretsUpdated } from './bots-client-secrets.js';
import { reduceSkillsUpdated } from './bots-client-skills.js';
import {
  reduceRoutineNoticePosted,
  reduceRoutinesUpdated,
  reduceRoutineWriteGuardUpdated,
} from './bots-client-routines.js';
import {
  reduceBotCreated,
  reduceBotsMerged,
  reduceConnectionReadyExecution,
  reduceExecutionTargetUpdated,
  reduceGroupUpserted,
  type ClientState,
} from './bots-client-state.js';
import {
  pendingUpdated,
  relayStep,
  runCancelled,
  runCompleted,
  runFailed,
  runProgress,
  runStarted,
  subagentUpdated,
  textDelta,
  thinkingDelta,
  toolApprovalRequested,
  toolApprovalResolved,
  toolCompleted,
  toolStarted,
  type RunReducer,
} from './run-events.js';
import type { SessionResynchronizer } from './session-sync.js';
import type { WsClient, WsConnectionStatus } from './ws-client.js';

export interface BotsClientWsBindings {
  readonly ws: WsClient;
  readonly sync: SessionResynchronizer;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
  readonly setMachinesLoaded: (loaded: boolean) => void;
  readonly onWsStatus: (status: WsConnectionStatus) => void;
  readonly onBotDeleted: (botId: string) => void;
  readonly onGroupDeleted: (groupId: string) => void;
  readonly onSessionRevoked: () => void;
  readonly onConnectionReady?: () => void;
}

function listenRunEvent<E extends ChatRunEventName>(
  bindings: BotsClientWsBindings,
  event: E,
  reduce: RunReducer<E>,
): () => void {
  return bindings.ws.onEvent(event, (payload, frame) => {
    const { state, followUp } = reduce(bindings.getState(), payload, frame.seq);
    if (state !== null) {
      bindings.updateState(state);
    }
    if (followUp !== null) {
      bindings.sync.follow(followUp);
    }
  });
}

/**
 * Registers all WebSocket status and server-push event listeners for `BotsClient`.
 */
export function bindBotsClientWsEvents(
  bindings: BotsClientWsBindings,
): Array<() => void> {
  const { ws, getState, updateState, setMachinesLoaded } = bindings;
  return [
    ws.onStatusChange((wsStatus) => bindings.onWsStatus(wsStatus)),
    ws.onEvent('connection.ready', (payload) => {
      setMachinesLoaded(false);
      const execPatch = reduceConnectionReadyExecution(getState(), payload);
      updateState({
        ...(execPatch ?? {}),
        voiceSttEnabled: Boolean(payload.voiceSttEnabled),
        modelTierStatuses: payload.modelTierStatuses ?? null,
        ...(payload.routineWriteGuardEnabled !== undefined
          ? { routineWriteGuardEnabled: payload.routineWriteGuardEnabled }
          : {}),
      });
      bindings.onConnectionReady?.();
    }),
    ws.onEvent('attention.updated', (payload) => {
      const prev = getState().attentionItems;
      const patch = reduceAttentionUpdated(payload.items);
      updateState(patch);
      notifyNewAttentionItems(prev, patch.attentionItems ?? []);
    }),
    ws.onEvent('activity.updated', (payload) => {
      const state = getState();
      updateState(reduceActivityUpdated(state, payload.item));
      notifyFailedActivityItem(state.activityItems, payload.item);
    }),
    ws.onEvent('digest.settings.updated', (payload) => {
      updateState(reduceDigestSettings(payload.settings));
    }),
    ws.onEvent('execution.target.updated', (payload) => {
      updateState(reduceExecutionTargetUpdated(getState(), payload));
    }),
    ws.onEvent('machines.updated', (payload) => {
      setMachinesLoaded(true);
      updateState({ machines: payload.machines });
    }),
    ws.onEvent('channels.updated', (payload) => {
      updateState(reduceChannelsUpdated(payload.channels));
    }),
    ws.onEvent('connectors.updated', (payload) => {
      updateState({ connectors: payload.connectors });
    }),
    ws.onEvent('secrets.updated', (payload) => {
      updateState(reduceSecretsUpdated(payload.secrets));
    }),
    ws.onEvent('connectors.oauth.completed', (payload) => {
      updateState({ lastConnectorOAuthResult: payload });
    }),
    ws.onEvent('connectors.setup.requested', (payload) => {
      updateState({ pendingConnectorSetup: payload });
    }),
    ws.onEvent('memories.updated', (payload) => {
      updateState(handleMemoriesUpdatedBroadcast(ws, getState(), payload));
    }),
    ws.onEvent('artifacts.updated', (payload) => {
      updateState(reduceArtifactUpdated(getState(), payload));
    }),
    ws.onEvent('artifacts.deleted', (payload) => {
      updateState(reduceArtifactDeleted(getState(), payload.artifactId));
    }),
    ws.onEvent('artifacts.state.updated', (payload) => {
      const patch = reduceArtifactStateUpdated(getState(), payload.state);
      if (Object.keys(patch).length > 0) {
        updateState(patch);
      }
    }),
    ws.onEvent('skills.updated', (payload) => {
      updateState(reduceSkillsUpdated(payload.skills));
    }),
    ws.onEvent('routines.updated', (payload) => {
      updateState(reduceRoutinesUpdated(getState(), payload.routines));
    }),
    ws.onEvent('routines.notice.posted', (payload) => {
      updateState(reduceRoutineNoticePosted(getState(), payload));
    }),
    ws.onEvent('routines.writeGuard.updated', (payload) => {
      updateState(reduceRoutineWriteGuardUpdated(payload.enabled));
    }),
    ws.onEvent('bots.created', (payload) => {
      updateState(reduceBotCreated(getState(), payload));
    }),
    ws.onEvent('bots.updated', ({ bots }) => {
      updateState(reduceBotsMerged(getState(), bots));
    }),
    ws.onEvent('bots.deleted', (payload) => {
      bindings.onBotDeleted(payload.botId);
    }),
    ws.onEvent('groups.created', (payload) => {
      updateState(reduceGroupUpserted(getState(), payload.group));
    }),
    ws.onEvent('groups.updated', (payload) => {
      updateState(reduceGroupUpserted(getState(), payload.group));
    }),
    ws.onEvent('groups.deleted', (payload) => {
      bindings.onGroupDeleted(payload.groupId);
    }),
    listenRunEvent(bindings, 'chat.run.started', runStarted),
    listenRunEvent(bindings, 'chat.thinking.delta', thinkingDelta),
    listenRunEvent(bindings, 'chat.progress', runProgress),
    listenRunEvent(bindings, 'chat.subagent.updated', subagentUpdated),
    listenRunEvent(bindings, 'chat.text.delta', textDelta),
    listenRunEvent(bindings, 'chat.tool.started', toolStarted),
    listenRunEvent(bindings, 'chat.tool.approval.requested', toolApprovalRequested),
    listenRunEvent(bindings, 'chat.tool.approval.resolved', toolApprovalResolved),
    listenRunEvent(bindings, 'chat.tool.completed', toolCompleted),
    listenRunEvent(bindings, 'chat.relay.step', relayStep),
    listenRunEvent(bindings, 'chat.run.completed', runCompleted),
    listenRunEvent(bindings, 'chat.run.cancelled', runCancelled),
    listenRunEvent(bindings, 'chat.run.failed', runFailed),
    ws.onEvent('chat.pending.updated', (payload) => {
      updateState(pendingUpdated(getState(), payload));
    }),
    ws.onEvent('session.revoked', () => {
      bindings.onSessionRevoked();
    }),
  ];
}

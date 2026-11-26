import type {
  ChatRunEventName,
  WsEventMap,
} from '@bots/protocol';
import {
  reduceBotCreated,
  reduceBotsList,
  reduceConnectionReadyExecution,
  reduceExecutionTargetUpdated,
  type ClientState,
} from './bots-client-state.js';
import {
  runCancelled,
  runCompleted,
  runFailed,
  runStarted,
  textDelta,
  thinkingDelta,
  toolApprovalRequested,
  toolApprovalResolved,
  toolCompleted,
  toolStarted,
  type RunReducer,
} from './run-events.js';
import type { ThreadResynchronizer } from './thread-sync.js';
import type { WsClient, WsConnectionStatus } from './ws-client.js';

export interface BotsClientWsBindings {
  readonly ws: WsClient;
  readonly sync: ThreadResynchronizer;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
  readonly setMachinesLoaded: (loaded: boolean) => void;
  readonly onWsStatus: (status: WsConnectionStatus) => void;
  readonly onBotDeleted: (botId: string) => void;
  readonly onThreadsUpdated: (payload: WsEventMap['threads.updated']) => void;
  readonly onSessionRevoked: () => void;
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
      const patch = reduceConnectionReadyExecution(getState(), payload);
      if (patch) {
        updateState(patch);
      }
    }),
    ws.onEvent('execution.target.updated', (payload) => {
      updateState(reduceExecutionTargetUpdated(getState(), payload));
    }),
    ws.onEvent('machines.updated', (payload) => {
      setMachinesLoaded(true);
      updateState({ machines: payload.machines });
    }),
    ws.onEvent('bots.created', (payload) => {
      updateState(reduceBotCreated(getState(), payload));
    }),
    ws.onEvent('bots.updated', ({ bots }) => {
      updateState(reduceBotsList(getState(), bots));
    }),
    ws.onEvent('bots.deleted', (payload) => {
      bindings.onBotDeleted(payload.botId);
    }),
    ws.onEvent('threads.updated', (payload) => {
      bindings.onThreadsUpdated(payload);
    }),
    listenRunEvent(bindings, 'chat.run.started', runStarted),
    listenRunEvent(bindings, 'chat.thinking.delta', thinkingDelta),
    listenRunEvent(bindings, 'chat.text.delta', textDelta),
    listenRunEvent(bindings, 'chat.tool.started', toolStarted),
    listenRunEvent(bindings, 'chat.tool.approval.requested', toolApprovalRequested),
    listenRunEvent(bindings, 'chat.tool.approval.resolved', toolApprovalResolved),
    listenRunEvent(bindings, 'chat.tool.completed', toolCompleted),
    listenRunEvent(bindings, 'chat.run.completed', runCompleted),
    listenRunEvent(bindings, 'chat.run.cancelled', runCancelled),
    listenRunEvent(bindings, 'chat.run.failed', runFailed),
    ws.onEvent('session.revoked', () => {
      bindings.onSessionRevoked();
    }),
  ];
}

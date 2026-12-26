import {
  cloneDestructiveActionPreview,
  type ChatMessageDto,
  type ChatRunEventName,
  type ChatRunSnapshot,
  type PendingChatMessage,
  type SubagentTaskProjection,
  type ToolCallProjection,
  type WsEventMap,
} from '@bots/protocol';

/** A run in progress, as this client has received it so far. */
export interface ActiveSessionRun {
  runId: string;
  botId: string;
  /** The prompt being answered. It stays on screen ahead of the reply. */
  prompt: ChatMessageDto;
  /**
   * `seq` of the run's last event applied. A resubscription resumes after it.
   */
  lastSeq: number;
  status: 'thinking' | 'streaming';
  thinking: string;
  statusText?: string;
  content: string;
  toolCalls: ToolCallProjection[];
  subagents: SubagentTaskProjection[];
}

/** The per-Session state that run events are folded into. */
export interface RunSyncState {
  readonly messagesBySessionId: Record<string, ChatMessageDto[]>;
  readonly activeRunBySessionId: Record<string, ActiveSessionRun | undefined>;
  readonly pendingMessageBySessionId: Record<
    string,
    PendingChatMessage | undefined
  >;
  readonly chatErrorBySessionId: Record<string, string | null | undefined>;
}

/** What an event cannot settle by itself, and asks to have done for it. */
export type RunFollowUp =
  /** Events of the run were missed: they are asked to be sent again. */
  | {
      readonly kind: 'catchUp';
      readonly sessionId: string;
      readonly runId: string;
      readonly afterSeq: number;
    }
  /**
   * A run ended that nothing here streamed, so the Session's messages are
   * behind.
   */
  | { readonly kind: 'reload'; readonly sessionId: string };

export interface RunEventOutcome {
  /** The change the event makes, or `null` when it makes none. */
  readonly state: Partial<RunSyncState> | null;
  readonly followUp: RunFollowUp | null;
}

/**
 * Folds one run event into the state. `seq` is the event frame's, when it has
 * one.
 */
export type RunReducer<E extends ChatRunEventName> = (
  state: RunSyncState,
  payload: WsEventMap[E],
  seq: number | undefined,
) => RunEventOutcome;

interface RunAddress {
  readonly sessionId: string;
  readonly runId: string;
}

const NOTHING: RunEventOutcome = { state: null, followUp: null };

/** Where an event's `seq` falls relative to the last one applied to its run. */
function orderOf(
  seq: number | undefined,
  lastSeq: number,
): 'next' | 'duplicate' | 'ahead' {
  if (seq === undefined) {
    return 'next';
  }
  if (seq <= lastSeq) {
    return 'duplicate';
  }
  return seq === lastSeq + 1 ? 'next' : 'ahead';
}

/** The run an event addresses, provided that run is the one being followed. */
function followedRun(
  state: RunSyncState,
  { sessionId, runId }: RunAddress,
): ActiveSessionRun | undefined {
  const run = state.activeRunBySessionId[sessionId];
  return run?.runId === runId ? run : undefined;
}

/** Appends `message`, unless one with the same id is already there. */
export function appendOnce(
  messages: readonly ChatMessageDto[],
  message: ChatMessageDto,
): ChatMessageDto[] {
  return messages.some((existing) => existing.id === message.id)
    ? [...messages]
    : [...messages, message];
}

/** A copy of `record` without `keys`; the record itself when there are none. */
export function omitKeys<T>(
  record: Record<string, T>,
  keys: readonly string[],
): Record<string, T> {
  if (keys.length === 0) {
    return record;
  }
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => !keys.includes(key)),
  );
}

/** The Session's messages as last read or streamed. */
export function messagesOf(
  state: RunSyncState,
  sessionId: string,
): ChatMessageDto[] {
  return state.messagesBySessionId[sessionId] ?? [];
}

/** The Session's messages as last read, a run still going ahead of its reply. */
export function withMessages(
  record: RunSyncState['messagesBySessionId'],
  sessionId: string,
  messages: ChatMessageDto[],
): RunSyncState['messagesBySessionId'] {
  return { ...record, [sessionId]: messages };
}

/** The run a `resume` answer carries, followed from its last event on. */
export function activeRunFromSnapshot(
  snapshot: ChatRunSnapshot,
): ActiveSessionRun {
  return {
    runId: snapshot.runId,
    botId: snapshot.botId,
    prompt: snapshot.userMessage,
    lastSeq: snapshot.seq,
    status: snapshot.status,
    thinking: snapshot.thinking,
    ...(snapshot.statusText !== undefined ? { statusText: snapshot.statusText } : {}),
    content: snapshot.content,
    toolCalls: snapshot.toolCalls.map((tool) => ({
      ...tool,
      ...(tool.executionTarget ? { executionTarget: { ...tool.executionTarget } } : {}),
      ...(tool.approval ? {
        approval: {
          ...tool.approval,
          ...(tool.approval.destructivePreview ? { destructivePreview: cloneDestructiveActionPreview(tool.approval.destructivePreview) } : {}),
        },
      } : {}),
    })),
    subagents: (snapshot.subagents ?? []).map((task) => ({ ...task })),
  };
}

function withEntry<T>(record: Record<string, T>, key: string, value: T): Record<string, T> {
  return { ...record, [key]: value };
}

function hasReply(message: ChatMessageDto): boolean {
  return (
    message.content.length > 0 ||
    (message.toolCalls?.length ?? 0) > 0 ||
    Boolean(message.runTrace?.budgetStop)
  );
}

/**
 * Applies a mid-run event to the run it belongs to. Events of a run are
 * numbered in order, so a gap in `seq` means the ones in between were lost
 * with the connection: they are asked for, not skipped over.
 */
function streamed(
  state: RunSyncState,
  payload: RunAddress,
  seq: number | undefined,
  patch: (run: ActiveSessionRun) => ActiveSessionRun,
): RunEventOutcome {
  const { sessionId } = payload;
  const run = followedRun(state, payload);
  if (run === undefined) {
    return NOTHING;
  }
  switch (orderOf(seq, run.lastSeq)) {
    case 'next':
      return {
        state: {
          activeRunBySessionId: withEntry(
            state.activeRunBySessionId,
            sessionId,
            {
              ...patch(run),
              lastSeq: seq ?? run.lastSeq,
            },
          ),
        },
        followUp: null,
      };
    case 'duplicate':
      return NOTHING;
    default:
      return {
        state: null,
        followUp: {
          kind: 'catchUp',
          sessionId,
          runId: run.runId,
          afterSeq: run.lastSeq,
        },
      };
  }
}

export const runStarted: RunReducer<'chat.run.started'> = (
  state,
  payload,
  seq,
) => {
  const { sessionId } = payload;
  const followed = state.activeRunBySessionId[sessionId];
  if (followed?.runId === payload.runId) {
    // Already being followed, so already counted from its first event.
    return NOTHING;
  }
  const run: ActiveSessionRun = {
    runId: payload.runId,
    botId: payload.botId,
    prompt: payload.userMessage,
    lastSeq: seq ?? 0,
    status: 'thinking',
    thinking: '',
    content: '',
    toolCalls: [],
    subagents: [],
  };
  const hasPromptMessage =
    run.prompt.content.trim().length > 0 ||
    (run.prompt.attachments?.length ?? 0) > 0;
  return {
    state: {
      ...(hasPromptMessage
        ? {
            messagesBySessionId: withEntry(
              state.messagesBySessionId,
              sessionId,
              appendOnce(messagesOf(state, sessionId), run.prompt),
            ),
          }
        : {}),
      activeRunBySessionId: withEntry(
        state.activeRunBySessionId,
        sessionId,
        run,
      ),
      chatErrorBySessionId: withEntry(
        state.chatErrorBySessionId,
        sessionId,
        null,
      ),
    },
    // Another run was being followed: how it ended is only in the Session's
    // messages.
    followUp: followed === undefined ? null : { kind: 'reload', sessionId },
  };
};

export const thinkingDelta: RunReducer<'chat.thinking.delta'> = (
  state,
  payload,
  seq,
) =>
  streamed(state, payload, seq, (run) => ({
    ...run,
    status: 'thinking',
    thinking: run.thinking + payload.delta,
  }));

export const runProgress: RunReducer<'chat.progress'> = (
  state,
  payload,
  seq,
) =>
  streamed(state, payload, seq, (run) => ({
    ...run,
    statusText: payload.statusText,
  }));

export const subagentUpdated: RunReducer<'chat.subagent.updated'> = (
  state,
  payload,
  seq,
) =>
  streamed(state, payload, seq, (run) => {
    const exists = run.subagents.some(
      (item) => item.taskId === payload.task.taskId,
    );
    const subagents = exists
      ? run.subagents.map((item) =>
          item.taskId === payload.task.taskId ? { ...payload.task } : item,
        )
      : [...run.subagents, { ...payload.task }];
    return {
      ...run,
      subagents,
    };
  });

export const textDelta: RunReducer<'chat.text.delta'> = (
  state,
  payload,
  seq,
) =>
  streamed(state, payload, seq, (run) => {
    const { statusText: _cleared, ...rest } = run;
    return {
      ...rest,
      status: 'streaming',
      content: run.content + payload.delta,
    };
  });

export const toolStarted: RunReducer<'chat.tool.started'> = (state, payload, seq) =>
  streamed(state, payload, seq, (run) => {
    const existing = run.toolCalls.find((t) => t.id === payload.toolCallId);
    const startedAt = existing?.startedAt ?? payload.startedAt;
    const target = existing?.executionTarget ?? payload.executionTarget;
    const next: ToolCallProjection = {
      ...(existing ?? { id: payload.toolCallId, name: payload.name, status: 'running' as const }),
      summary: payload.summary,
      ...(payload.input !== undefined ? { input: payload.input } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(target ? { executionTarget: { ...target } } : {}),
    };
    return {
      ...run,
      toolCalls: existing
        ? run.toolCalls.map((t) => (t.id === payload.toolCallId ? next : t))
        : [...run.toolCalls, next],
    };
  });

export const toolCompleted: RunReducer<'chat.tool.completed'> = (
  state,
  payload,
  seq,
) =>
  streamed(state, payload, seq, (run) => ({
    ...run,
    toolCalls: run.toolCalls.map((tool) =>
      tool.id === payload.toolCallId ? settledToolCall(tool, payload) : tool,
    ),
  }));

function settledToolCall(
  tool: ToolCallProjection,
  payload: WsEventMap['chat.tool.completed'],
): ToolCallProjection {
  const target = payload.executionTarget ?? tool.executionTarget;
  return {
    ...tool,
    status: payload.isError === true ? 'error' : 'completed',
    summary: payload.summary,
    ...(payload.input !== undefined ? { input: payload.input } : {}),
    ...(payload.output !== undefined ? { output: payload.output } : {}),
    ...(payload.isError !== undefined ? { isError: payload.isError } : {}),
    ...(payload.completedAt !== undefined ? { completedAt: payload.completedAt } : {}),
    ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
    ...(target ? { executionTarget: { ...target } } : {}),
  };
}

export const toolApprovalRequested: RunReducer<'chat.tool.approval.requested'> = (
  state,
  payload,
  seq,
) =>
  streamed(state, payload, seq, (run) => {
    const approval = {
      approvalId: payload.approvalId,
      category: payload.category,
      machineId: payload.machineId,
      machineLabel: payload.machineLabel,
      toolName: payload.toolName,
      summary: payload.summary,
      expiresAt: payload.expiresAt,
      ...(payload.taintSource ? { taintSource: payload.taintSource } : {}),
      ...(payload.destructivePreview ? { destructivePreview: cloneDestructiveActionPreview(payload.destructivePreview) } : {}),
    };
    const exists = run.toolCalls.some((tool) => tool.id === payload.toolCallId);
    const toolCalls = exists
      ? run.toolCalls.map((tool) =>
          tool.id === payload.toolCallId
            ? {
                ...tool,
                status: 'awaiting_approval' as const,
                summary: payload.summary,
                approval,
                ...(payload.input !== undefined ? { input: payload.input } : {}),
              }
            : tool,
        )
      : [
          ...run.toolCalls,
          {
            id: payload.toolCallId,
            name: payload.toolName,
            status: 'awaiting_approval' as const,
            summary: payload.summary,
            approval,
            ...(payload.input !== undefined ? { input: payload.input } : {}),
          },
        ];
    return { ...run, toolCalls };
  });

function statusForApprovalOutcome(
  outcome: WsEventMap['chat.tool.approval.resolved']['outcome'],
): ToolCallProjection['status'] {
  if (outcome === 'allow_once' || outcome === 'allow_for_session') {
    return 'running';
  }
  return outcome === 'cancelled' ? 'cancelled' : 'error';
}

export const toolApprovalResolved: RunReducer<'chat.tool.approval.resolved'> = (
  state,
  payload,
  seq,
) =>
  streamed(state, payload, seq, (run) => ({
    ...run,
    toolCalls: run.toolCalls.map((tool) =>
      tool.id === payload.toolCallId ||
      tool.approval?.approvalId === payload.approvalId
        ? {
            ...tool,
            status: statusForApprovalOutcome(payload.outcome),
            ...(tool.approval
              ? { approval: { ...tool.approval, outcome: payload.outcome } }
              : {}),
          }
        : tool,
    ),
  }));

/**
 * Closes the run with the whole message its last event carries. Unlike a delta
 * that message needs nothing that came before it, so it lands even while
 * earlier events are still owed.
 */
function endRun(
  state: RunSyncState,
  payload: RunAddress & { readonly message: ChatMessageDto },
  seq: number | undefined,
): RunEventOutcome {
  const { sessionId } = payload;
  const run = followedRun(state, payload);
  if (run === undefined) {
    // Nothing here streamed this run, so its prompt is not on screen either:
    // the Session's messages are read whole rather than its reply alone. While
    // another run of the Session is being followed, that run brings them up to
    // date.
    return state.activeRunBySessionId[sessionId] === undefined
      ? { state: null, followUp: { kind: 'reload', sessionId } }
      : NOTHING;
  }
  if (orderOf(seq, run.lastSeq) === 'duplicate') {
    return NOTHING;
  }
  const messages = messagesOf(state, sessionId);
  const withReply = hasReply(payload.message)
    ? appendOnce(messages, payload.message)
    : messages;
  return {
    state: {
      messagesBySessionId: withEntry(
        state.messagesBySessionId,
        sessionId,
        withReply,
      ),
      activeRunBySessionId: omitKeys(state.activeRunBySessionId, [sessionId]),
    },
    followUp: null,
  };
}

export const relayStep: RunReducer<'chat.relay.step'> = (
  state,
  payload,
  seq,
) => {
  const { sessionId } = payload;
  const run = followedRun(state, payload);
  if (run === undefined) {
    return NOTHING;
  }
  switch (orderOf(seq, run.lastSeq)) {
    case 'next': {
      const messages = messagesOf(state, sessionId);
      const nextMessages = hasReply(payload.completedMessage)
        ? appendOnce(messages, payload.completedMessage)
        : messages;
      const { statusText: _cleared, ...runRest } = run;
      return {
        state: {
          messagesBySessionId: withEntry(
            state.messagesBySessionId,
            sessionId,
            nextMessages,
          ),
          activeRunBySessionId: withEntry(
            state.activeRunBySessionId,
            sessionId,
            {
              ...runRest,
              botId: payload.nextBotId,
              lastSeq: seq ?? run.lastSeq,
              status: 'thinking',
              thinking: '',
              content: '',
              toolCalls: [],
              subagents: [],
            },
          ),
        },
        followUp: null,
      };
    }
    case 'duplicate':
      return NOTHING;
    default:
      return {
        state: null,
        followUp: {
          kind: 'catchUp',
          sessionId,
          runId: run.runId,
          afterSeq: run.lastSeq,
        },
      };
  }
};

export const runCompleted: RunReducer<'chat.run.completed'> = endRun;
export const runCancelled: RunReducer<'chat.run.cancelled'> = endRun;

export const runFailed: RunReducer<'chat.run.failed'> = (
  state,
  payload,
  seq,
) => {
  const { sessionId } = payload;
  const run = followedRun(state, payload);
  if (run === undefined || orderOf(seq, run.lastSeq) === 'duplicate') {
    return NOTHING;
  }
  return {
    state: {
      activeRunBySessionId: omitKeys(state.activeRunBySessionId, [sessionId]),
      chatErrorBySessionId: withEntry(
        state.chatErrorBySessionId,
        sessionId,
        payload.error.message,
      ),
    },
    followUp: null,
  };
};

export function pendingUpdated(
  state: RunSyncState,
  payload: WsEventMap['chat.pending.updated'],
): Partial<RunSyncState> {
  const { sessionId, pendingMessage, error } = payload;
  return {
    pendingMessageBySessionId:
      pendingMessage === null
        ? omitKeys(state.pendingMessageBySessionId, [sessionId])
        : withEntry(state.pendingMessageBySessionId, sessionId, pendingMessage),
    ...(error
      ? { chatErrorBySessionId: withEntry(state.chatErrorBySessionId, sessionId, error.message) }
      : {}),
  };
}

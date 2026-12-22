import type {
  ChatRunSnapshot,
  PendingChatMessage,
  WsEventFrame,
  WsMethodMap,
} from '@bots/protocol';
import type { ChatRunRecord } from '../repositories/chat-runs-store.js';
import type { BotsRepository } from '../repositories/types.js';
import {
  planRunReplay,
  type BufferedRunEvent,
  type RunCursor,
  type RunReplayPlan,
  type SessionRunLog,
} from './run-buffer.js';
import type { ActiveRun } from './run-state.js';

type ChatSubscribeResult = WsMethodMap['chat.subscribe']['result'];

export type RunDelivery = (
  result: ChatSubscribeResult,
  frames: readonly WsEventFrame[],
) => void;

type Delivery = [ChatSubscribeResult, WsEventFrame[]];

/** What the orchestrator knows about the runs of its Sessions. */
export interface RunSubscriptionSource {
  readonly repository: BotsRepository;
  logOf(sessionId: string): SessionRunLog | null;
  activeRunOf(sessionId: string): ActiveRun | null;
  pendingMessageOf(sessionId: string): PendingChatMessage | null;
}

/**
 * Catches a subscriber up with a Session's run. The frames of a `replay` are
 * handed to `deliver` together with its result, in one synchronous call, so no
 * live event can slip in between the two.
 */
export async function deliverRunSubscription(
  source: RunSubscriptionSource,
  sessionId: string,
  cursor: RunCursor,
  deliver: RunDelivery,
): Promise<void> {
  const inMemory = planRunReplay(source.logOf(sessionId), cursor);
  if (inMemory.kind !== 'unknown') {
    deliver(...toDelivery(source, sessionId, inMemory));
    return;
  }

  const record = await loadRunRecord(source.repository, sessionId, cursor.runId);
  // Memory may have caught up while the record loaded, and it streams better.
  const settled = planRunReplay(source.logOf(sessionId), cursor);
  const fromRecord =
    settled.kind === 'unknown' && record ? snapshotOf(record) : settled;
  deliver(...toDelivery(source, sessionId, fromRecord));
}

function toDelivery(
  source: RunSubscriptionSource,
  sessionId: string,
  plan: RunReplayPlan,
): Delivery {
  const pendingMessage = source.pendingMessageOf(sessionId);
  const pendingPatch = pendingMessage ? { pendingMessage } : {};
  switch (plan.kind) {
    case 'replay':
      return [
        {
          mode: 'replay',
          sessionId,
          runId: plan.runId,
          toSeq: plan.toSeq,
          active: plan.active,
          ...pendingPatch,
        },
        plan.frames.map(toEventFrame),
      ];
    case 'resume':
      return [resumeAnswer(source, sessionId, plan.runId, pendingMessage), []];
    case 'snapshot':
      return [
        {
          mode: 'snapshot',
          sessionId,
          runId: plan.runId,
          status: plan.status,
          ...pendingPatch,
        },
        [],
      ];
    case 'unknown':
      return [
        {
          mode: 'snapshot',
          sessionId,
          runId: null,
          status: null,
          ...pendingPatch,
        },
        [],
      ];
  }
}

/** The run's whole state to take over from, or where it stands if gone. */
function resumeAnswer(
  source: RunSubscriptionSource,
  sessionId: string,
  runId: string,
  pendingMessage: PendingChatMessage | null,
): ChatSubscribeResult {
  const run = source.activeRunOf(sessionId);
  return run?.runId === runId
    ? { mode: 'resume', sessionId, run: toRunSnapshot(run, pendingMessage) }
    : {
        mode: 'snapshot',
        sessionId,
        runId,
        status: 'running',
        ...(pendingMessage ? { pendingMessage } : {}),
      };
}

function toEventFrame(frame: BufferedRunEvent): WsEventFrame {
  return {
    type: 'event',
    event: frame.envelope.event,
    seq: frame.seq,
    payload: frame.envelope.payload,
  };
}

/** The run's whole state, as of the last event it published. */
function toRunSnapshot(
  run: ActiveRun,
  pendingMessage: PendingChatMessage | null,
): ChatRunSnapshot {
  return {
    runId: run.runId,
    botId: run.botId,
    userMessage: run.userMessage,
    status: run.projection.content.length > 0 ? 'streaming' : 'thinking',
    thinking: run.projection.thinking,
    ...(run.projection.statusText !== undefined
      ? { statusText: run.projection.statusText }
      : {}),
    content: run.projection.content,
    toolCalls: [...run.projection.toolCalls],
    ...(run.projection.subagents.length > 0
      ? { subagents: [...run.projection.subagents] }
      : {}),
    ...(pendingMessage ? { pendingMessage } : {}),
    seq: Math.max(1, run.buffer.lastSeq),
  };
}

async function loadRunRecord(
  repository: BotsRepository,
  sessionId: string,
  runId: string | undefined,
): Promise<ChatRunRecord | null> {
  const record =
    runId !== undefined
      ? await repository.findChatRunById(runId)
      : await repository.findRunningChatRunBySessionId(sessionId);
  // A run named by id has to belong to the Session the caller was granted.
  return record?.sessionId === sessionId ? record : null;
}

function snapshotOf(record: ChatRunRecord): RunReplayPlan {
  return { kind: 'snapshot', runId: record.id, status: record.status };
}

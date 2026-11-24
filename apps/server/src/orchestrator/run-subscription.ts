import type {
  ChatRunSnapshot,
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
  type ThreadRunLog,
} from './run-buffer.js';
import type { ActiveRun } from './run-state.js';

type ThreadsSubscribeResult = WsMethodMap['threads.subscribe']['result'];

export type RunDelivery = (
  result: ThreadsSubscribeResult,
  frames: readonly WsEventFrame[],
) => void;

type Delivery = [ThreadsSubscribeResult, WsEventFrame[]];

/** What the orchestrator knows about the runs of its Threads. */
export interface RunSubscriptionSource {
  readonly repository: BotsRepository;
  logOf(threadId: string): ThreadRunLog | null;
  activeRunOf(threadId: string): ActiveRun | null;
}

/**
 * Catches a subscriber up with a Thread's run. The frames of a `replay` are
 * handed to `deliver` together with its result, in one synchronous call, so no
 * live event can slip in between the two.
 */
export async function deliverRunSubscription(
  source: RunSubscriptionSource,
  threadId: string,
  cursor: RunCursor,
  deliver: RunDelivery,
): Promise<void> {
  const inMemory = planRunReplay(source.logOf(threadId), cursor);
  if (inMemory.kind !== 'unknown') {
    deliver(...toDelivery(source, threadId, inMemory));
    return;
  }

  const record = await loadRunRecord(source.repository, threadId, cursor.runId);
  // Memory may have caught up while the record loaded, and it streams better.
  const settled = planRunReplay(source.logOf(threadId), cursor);
  const fromRecord =
    settled.kind === 'unknown' && record ? snapshotOf(record) : settled;
  deliver(...toDelivery(source, threadId, fromRecord));
}

function toDelivery(
  source: RunSubscriptionSource,
  threadId: string,
  plan: RunReplayPlan,
): Delivery {
  switch (plan.kind) {
    case 'replay':
      return [
        {
          mode: 'replay',
          threadId,
          runId: plan.runId,
          toSeq: plan.toSeq,
          active: plan.active,
        },
        plan.frames.map(toEventFrame),
      ];
    case 'resume':
      return [resumeAnswer(source, threadId, plan.runId), []];
    case 'snapshot':
      return [
        { mode: 'snapshot', threadId, runId: plan.runId, status: plan.status },
        [],
      ];
    case 'unknown':
      return [{ mode: 'snapshot', threadId, runId: null, status: null }, []];
  }
}

/** The run's whole state to take over from, or where it stands if gone. */
function resumeAnswer(
  source: RunSubscriptionSource,
  threadId: string,
  runId: string,
): ThreadsSubscribeResult {
  const run = source.activeRunOf(threadId);
  return run?.runId === runId
    ? { mode: 'resume', threadId, run: toRunSnapshot(run) }
    : { mode: 'snapshot', threadId, runId, status: 'running' };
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
function toRunSnapshot(run: ActiveRun): ChatRunSnapshot {
  return {
    runId: run.runId,
    botId: run.botId,
    userMessage: run.userMessage,
    status: run.projection.content.length > 0 ? 'streaming' : 'thinking',
    thinking: run.projection.thinking,
    content: run.projection.content,
    toolCalls: [...run.projection.toolCalls],
    seq: Math.max(1, run.buffer.lastSeq),
  };
}

async function loadRunRecord(
  repository: BotsRepository,
  threadId: string,
  runId: string | undefined,
): Promise<ChatRunRecord | null> {
  const record =
    runId !== undefined
      ? await repository.findChatRunById(runId)
      : await repository.findRunningChatRunByThreadId(threadId);
  // A run named by id has to belong to the Thread the caller was granted.
  return record?.threadId === threadId ? record : null;
}

function snapshotOf(record: ChatRunRecord): RunReplayPlan {
  return { kind: 'snapshot', runId: record.id, status: record.status };
}

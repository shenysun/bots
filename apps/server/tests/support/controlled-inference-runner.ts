import { randomUUID } from 'node:crypto';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type { ChatMessageDto, RunBudgetStopInfo } from '@bots/protocol';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../../src/orchestrator/types.js';
import { HOST_TRANSCRIPT_PROJECT_KEY } from '../../src/transcript/session-store.js';
import { handledPromise, waitFor } from './async.js';

/** What the turn is to do next: stream an event, or end (`null`). */
type Queued = InferenceStreamEvent | null;

const END_OF_TURN = null;
const DONE: IteratorResult<InferenceStreamEvent> = {
  done: true,
  value: undefined,
};

/**
 * One turn, played by the test that holds it: it streams only what it is told
 * to, and ends the moment its run is aborted, as the SDK's stream does.
 */
export class ControlledTurn implements AsyncIterable<InferenceStreamEvent> {
  readonly request: InferenceRunRequest;
  /** Resolves once the stream is over, by its reply, a failure or an abort. */
  readonly finished: Promise<void>;

  private readonly settle: () => void;
  private queued: readonly Queued[] = [];
  private wakers: readonly (() => void)[] = [];
  private failure: unknown = null;
  private sessionId: string | null = null;
  private reply = '';

  constructor(request: InferenceRunRequest) {
    this.request = request;
    const ended = handledPromise<void>();
    this.finished = ended.promise;
    this.settle = ended.resolve;
    request.signal?.addEventListener('abort', () => this.abort(), {
      once: true,
    });
    if (request.signal?.aborted) {
      this.abort();
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<InferenceStreamEvent> {
    return { next: () => this.next(), return: () => this.end() };
  }

  /** Streams one event to the orchestrator. */
  emit(event: InferenceStreamEvent): void {
    this.queued = [...this.queued, event];
    this.wakeAll();
  }

  /** Names the session the turn is being written to, as the SDK reports it. */
  bindSession(sessionId: string): void {
    this.sessionId = sessionId;
    this.emit({ type: 'session_id', sessionId });
  }

  thinking(delta: string): void {
    this.emit({ type: 'thinking_delta', delta });
  }

  /** Streams a piece of the reply. */
  text(delta: string): void {
    this.reply += delta;
    this.emit({ type: 'text_delta', delta });
  }

  /** Starts a tool call, which stays under way until the turn ends. */
  startTool(toolCallId: string, summary: string): void {
    this.emit({
      type: 'tool_started',
      toolCallId,
      name: 'sandbox_exec',
      summary,
    });
  }

  /**
   * Ends the turn with its reply, written to the transcript as the SDK writes
   * it.
   */
  complete(): void {
    void this.writeReplyThenComplete();
  }

  /** Ends the turn with a budget or loop circuit-breaker stop. */
  budgetStop(budgetStop: RunBudgetStopInfo): void {
    this.endWith({ type: 'budget_stopped', budgetStop });
  }

  /** Ends the turn with a failure, as a model or API error does. */
  fail(error: Error): void {
    this.stopWith(error);
  }

  private async next(): Promise<IteratorResult<InferenceStreamEvent>> {
    const event = await this.dequeue();
    if (event === END_OF_TURN) {
      this.settle();
      return DONE;
    }
    return { done: false, value: event };
  }

  /** Ends the stream where it stands: the consumer has let go of it. */
  private end(): Promise<IteratorResult<InferenceStreamEvent>> {
    this.queued = [END_OF_TURN];
    this.settle();
    return Promise.resolve(DONE);
  }

  /**
   * The next event, waiting for one if none is queued; `null` once the turn
   * ends.
   */
  private async dequeue(): Promise<Queued> {
    for (;;) {
      if (this.failure !== null) {
        this.settle();
        throw this.failure;
      }
      const [next, ...rest] = this.queued;
      if (next !== undefined) {
        this.queued = rest;
        return next;
      }
      await new Promise<void>((wake) => {
        this.wakers = [...this.wakers, wake];
      });
    }
  }

  private async writeReplyThenComplete(): Promise<void> {
    const sessionId = this.sessionId ?? this.request.resumeSessionId;
    if (sessionId === null) {
      this.fail(
        new Error('A turn has to name its session before it can complete'),
      );
      return;
    }
    const { message, entries } = this.storedTurn();
    try {
      await this.request.sessionStore.append(
        { projectKey: HOST_TRANSCRIPT_PROJECT_KEY, sessionId },
        entries,
      );
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.endWith({ type: 'completed', message });
  }

  /**
   * Streams `event` and ends the turn with it, as the SDK's stream ends with
   * its reply.
   */
  private endWith(event: InferenceStreamEvent): void {
    this.queued = [...this.queued, event, END_OF_TURN];
    this.wakeAll();
  }

  /** The turn as it ends up stored: the prompt, then the reply so far. */
  private storedTurn(): {
    message: ChatMessageDto;
    entries: SessionStoreEntry[];
  } {
    const timestamp = new Date().toISOString();
    const message: ChatMessageDto = {
      id: randomUUID(),
      role: 'assistant',
      content: this.reply,
      createdAt: timestamp,
    };
    return {
      message,
      entries: [
        {
          type: 'user',
          uuid: randomUUID(),
          timestamp,
          message: { role: 'user', content: this.request.userMessage },
        },
        {
          type: 'assistant',
          uuid: message.id,
          timestamp,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: this.reply }],
          },
        },
      ],
    };
  }

  /** The run was stopped: what was queued is dropped and the stream fails. */
  private abort(): void {
    this.stopWith(new Error('The turn was aborted'));
  }

  private stopWith(error: unknown): void {
    this.queued = [];
    this.failure = error;
    this.settle();
    this.wakeAll();
  }

  private wakeAll(): void {
    const wakers = this.wakers;
    this.wakers = [];
    for (const wake of wakers) {
      wake();
    }
  }
}

/** Serves every turn through a `ControlledTurn` the test plays. */
export class ControlledInferenceRunner implements InferenceRunner {
  private started: readonly ControlledTurn[] = [];

  /** Every turn started so far, oldest first. */
  get turns(): readonly ControlledTurn[] {
    return this.started;
  }

  runTurn(request: InferenceRunRequest): AsyncIterable<InferenceStreamEvent> {
    const turn = new ControlledTurn(request);
    this.started = [...this.started, turn];
    return turn;
  }
}

/** The `index`-th turn, from 0, once the orchestrator has started it. */
export async function startedTurn(
  runner: ControlledInferenceRunner,
  index = 0,
): Promise<ControlledTurn> {
  await waitFor(() => runner.turns.length > index);
  const [turn] = runner.turns.slice(index);
  if (turn === undefined) {
    throw new Error(`Turn ${index} never started`);
  }
  return turn;
}

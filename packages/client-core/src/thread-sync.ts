import type {
  ChatRunSnapshot,
  ThreadMessageDto,
  WsMethodMap,
} from '@bots/protocol';
import {
  activeRunFromSnapshot,
  appendOnce,
  messagesOf,
  omitKeys,
  withMessages,
  type RunFollowUp,
  type RunSyncState,
} from './run-events.js';

/** What a subscription asks for: the run, and the event to start after. */
export type RunCursor = Pick<
  WsMethodMap['threads.subscribe']['params'],
  'runId' | 'afterSeq'
>;

type SubscribeResult = WsMethodMap['threads.subscribe']['result'];
type SnapshotAnswer = Extract<SubscribeResult, { mode: 'snapshot' }>;

/** What a resynchronization needs to know and change, transport aside. */
export interface ThreadSyncHost {
  getState(): ThreadSyncState;
  /**
   * Whether the Thread's messages are complete as of everything published on
   * this connection.
   */
  isCurrent(threadId: string): boolean;
  apply(patch: Partial<RunSyncState>): void;
  /** Reads the Thread's messages whole. Rejects when they cannot be read. */
  readThreadMessages(threadId: string): Promise<ThreadMessageDto[]>;
  /**
   * Asks the server what became of the Thread's run, handing its answer to
   * `take` as the answer's frame is read, ahead of any event frame read after
   * it. Resolves once it was handed over; rejects when there is no answer.
   */
  subscribe(
    threadId: string,
    cursor: RunCursor,
    take: (result: SubscribeResult) => void,
  ): Promise<void>;
}

/** What is followed of each Thread's run, and which Thread is on screen. */
export interface ThreadSyncState extends RunSyncState {
  readonly selectedThreadId: string | null;
}

/** Shown where a run ended in a failure whose event was never received. */
const INTERRUPTED_REPLY_MESSAGE = 'The reply was interrupted.';

/** A subscription under way, and what settles once its answer is applied. */
interface Subscription {
  /**
   * Identifies this attempt, so an answer arriving late cannot apply over a
   * newer one.
   */
  readonly token: object;
  readonly done: Promise<void>;
}

/** Asks for exactly the events of the Thread's run not applied yet. */
function cursorFor(state: RunSyncState, threadId: string): RunCursor {
  const run = state.activeRunByThreadId[threadId];
  return run === undefined ? {} : { runId: run.runId, afterSeq: run.lastSeq };
}

/**
 * Keeps a client's view of each Thread's run in step with the server's across
 * what a connection cannot deliver itself: events lost with a dropped
 * connection, and runs that began or ended while nothing was streaming them.
 *
 * The server's answer to a subscription decides the repair. Missed events are
 * resent and simply applied; a run's whole state replaces what was being
 * followed of it; and a run found to be over is let go, with the Thread's
 * messages reread wherever they could be behind.
 */
export class ThreadResynchronizer {
  private readonly inFlight = new Map<string, Subscription>();

  constructor(private readonly host: ThreadSyncHost) {}

  /**
   * Catches up every Thread that may have changed while the connection was
   * down: those with a run still being followed, and the one on screen.
   * Never rejects.
   */
  async reconnected(): Promise<void> {
    const { activeRunByThreadId, selectedThreadId } = this.host.getState();
    const followedIds = Object.entries(activeRunByThreadId)
      .filter(([, run]) => run !== undefined)
      .map(([threadId]) => threadId);
    const threadIds =
      selectedThreadId === null
        ? followedIds
        : [...new Set([...followedIds, selectedThreadId])];
    const catchingUp = threadIds.map((threadId) => this.attach(threadId));
    await Promise.allSettled(catchingUp);
  }

  /** Carries out what an event could not settle itself. */
  follow(followUp: RunFollowUp): void {
    if (followUp.kind === 'reload') {
      this.reload(followUp.threadId);
      return;
    }
    void this.attach(followUp.threadId, {
      runId: followUp.runId,
      afterSeq: followUp.afterSeq,
    });
  }

  /**
   * Asks the server what became of the Thread's run, and repairs the view from
   * its answer. A subscription already under way is joined, not repeated.
   */
  attach(threadId: string, cursor?: RunCursor): Promise<void> {
    const underWay = this.inFlight.get(threadId);
    if (underWay) {
      return underWay.done;
    }
    const token = {};
    // Registered before the ask, so an answer however prompt finds it.
    const done = Promise.resolve().then(() =>
      this.ask(threadId, cursor, token),
    );
    this.inFlight.set(threadId, { token, done });
    return done;
  }

  /** Resolves once the Thread's subscription under way, if any, is applied. */
  settled(threadId: string): Promise<void> {
    return this.inFlight.get(threadId)?.done ?? Promise.resolve();
  }

  /** Drops a Thread's subscription under way, so its answer is not applied. */
  forget(threadId: string): void {
    this.inFlight.delete(threadId);
  }

  reset(): void {
    this.inFlight.clear();
  }

  /**
   * Asks what became of the Thread's run. The answer is applied as its frame is
   * read: read together with a later event of the run, it still lands first, as
   * it was sent first. Nothing is repaired on a guess when it goes unanswered.
   */
  private async ask(
    threadId: string,
    cursor: RunCursor | undefined,
    token: object,
  ): Promise<void> {
    const effective = cursor ?? cursorFor(this.host.getState(), threadId);
    try {
      await this.host.subscribe(threadId, effective, (answer) =>
        this.take(threadId, token, answer),
      );
    } catch {
      // The next event with a gap, or the next reconnection, asks again.
      this.retire(threadId, token);
    }
  }

  /**
   * Applies an answer, provided the subscription it answers is still under
   * way.
   */
  private take(threadId: string, token: object, result: SubscribeResult): void {
    // Retired first: the answer may ask for the Thread's messages, which must
    // not wait on this very subscription.
    if (this.retire(threadId, token)) {
      this.apply(threadId, result);
    }
  }

  /**
   * Whether the subscription under way for the Thread is this one, which from
   * here on is no longer under way.
   */
  private retire(threadId: string, token: object): boolean {
    const mine = this.inFlight.get(threadId)?.token === token;
    if (mine) {
      this.inFlight.delete(threadId);
    }
    return mine;
  }

  private apply(threadId: string, result: SubscribeResult): void {
    switch (result.mode) {
      case 'replay':
        // The events follow on their own frames, each counted against `seq`.
        return;
      case 'resume':
        this.adopt(threadId, result.run);
        return;
      case 'snapshot':
        this.realign(threadId, result);
    }
  }

  /**
   * Takes over a run from its whole state, as the events before its `seq` are
   * not resent.
   */
  private adopt(threadId: string, snapshot: ChatRunSnapshot): void {
    const state = this.host.getState();
    const followed = state.activeRunByThreadId[threadId];
    const run = activeRunFromSnapshot(snapshot);
    this.host.apply({
      activeRunByThreadId: { ...state.activeRunByThreadId, [threadId]: run },
      messagesByThreadId: withMessages(
        state.messagesByThreadId,
        threadId,
        appendOnce(messagesOf(state, threadId), run.prompt),
      ),
      chatErrorByThreadId: { ...state.chatErrorByThreadId, [threadId]: null },
    });
    // Behind either way: another run was being followed, or none was and the
    // messages were read on an earlier connection.
    const messagesBehind =
      followed !== undefined
        ? followed.runId !== run.runId
        : !this.host.isCurrent(threadId);
    if (messagesBehind) {
      this.reload(threadId);
    }
  }

  /**
   * Lets go of the run a `snapshot` answer says is no longer going, then
   * rereads the Thread's messages wherever they could be behind.
   */
  private realign(threadId: string, snapshot: SnapshotAnswer): void {
    const { activeRunByThreadId, chatErrorByThreadId } = this.host.getState();
    const followed = activeRunByThreadId[threadId];
    if (followed === undefined && this.host.isCurrent(threadId)) {
      // Nothing is being followed, and nothing has changed since the messages
      // were last read.
      return;
    }
    const missedEnd =
      followed !== undefined &&
      (snapshot.runId === null || snapshot.runId === followed.runId);
    this.host.apply({
      activeRunByThreadId: omitKeys(activeRunByThreadId, [threadId]),
      ...(missedEnd && snapshot.status === 'failed'
        ? {
            chatErrorByThreadId: {
              ...chatErrorByThreadId,
              [threadId]: INTERRUPTED_REPLY_MESSAGE,
            },
          }
        : {}),
    });
    this.reload(threadId);
  }

  /**
   * Reads the Thread's messages whole. A failed read is retried by the next
   * attempt.
   */
  private reload(threadId: string): void {
    void this.host.readThreadMessages(threadId).catch(() => undefined);
  }
}

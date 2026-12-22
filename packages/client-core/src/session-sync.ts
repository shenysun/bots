import type {
  ChatMessageDto,
  ChatRunSnapshot,
  WsMethodMap,
} from '@bots/protocol';
import {
  activeRunFromSnapshot,
  appendOnce,
  messagesOf,
  omitKeys,
  pendingUpdated,
  withMessages,
  type RunFollowUp,
  type RunSyncState,
} from './run-events.js';

/** What a subscription asks for: the run, and the event to start after. */
export type RunCursor = Pick<
  WsMethodMap['chat.subscribe']['params'],
  'runId' | 'afterSeq'
>;

type SubscribeResult = WsMethodMap['chat.subscribe']['result'];
type SnapshotAnswer = Extract<SubscribeResult, { mode: 'snapshot' }>;

/** What a resynchronization needs to know and change, transport aside. */
export interface SessionSyncHost {
  getState(): SessionSyncState;
  /**
   * Whether the Session's messages are complete as of everything published on
   * this connection.
   */
  isCurrent(sessionId: string): boolean;
  apply(patch: Partial<RunSyncState>): void;
  /** Reads the Session's messages whole. Rejects when they cannot be read. */
  readSessionMessages(sessionId: string): Promise<ChatMessageDto[]>;
  /**
   * Asks the server what became of the Session's run, handing its answer to
   * `take` as the answer's frame is read, ahead of any event frame read after
   * it. Resolves once it was handed over; rejects when there is no answer.
   */
  subscribe(
    sessionId: string,
    cursor: RunCursor,
    take: (result: SubscribeResult) => void,
  ): Promise<void>;
}

/** What is followed of each Session's run, and which Session is on screen. */
export interface SessionSyncState extends RunSyncState {
  readonly selectedSessionId: string | null;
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

/** Asks for exactly the events of the Session's run not applied yet. */
function cursorFor(state: RunSyncState, sessionId: string): RunCursor {
  const run = state.activeRunBySessionId[sessionId];
  return run === undefined ? {} : { runId: run.runId, afterSeq: run.lastSeq };
}

/**
 * Keeps a client's view of each Session's run in step with the server's across
 * what a connection cannot deliver itself: events lost with a dropped
 * connection, and runs that began or ended while nothing was streaming them.
 *
 * The server's answer to a subscription decides the repair. Missed events are
 * resent and simply applied; a run's whole state replaces what was being
 * followed of it; and a run found to be over is let go, with the Session's
 * messages reread wherever they could be behind.
 */
export class SessionResynchronizer {
  private readonly inFlight = new Map<string, Subscription>();

  constructor(private readonly host: SessionSyncHost) {}

  /**
   * Catches up every Session that may have changed while the connection was
   * down: those with a run still being followed, and the one on screen.
   * Never rejects.
   */
  async reconnected(): Promise<void> {
    const {
      activeRunBySessionId,
      pendingMessageBySessionId,
      selectedSessionId,
    } = this.host.getState();
    const followedIds = Object.entries(activeRunBySessionId)
      .filter(([, run]) => run !== undefined)
      .map(([sessionId]) => sessionId);
    const pendingIds = Object.entries(pendingMessageBySessionId)
      .filter(([, msg]) => msg !== undefined)
      .map(([sessionId]) => sessionId);
    const sessionIds = [
      ...new Set([
        ...followedIds,
        ...pendingIds,
        ...(selectedSessionId === null ? [] : [selectedSessionId]),
      ]),
    ];
    const catchingUp = sessionIds.map((sessionId) => this.attach(sessionId));
    await Promise.allSettled(catchingUp);
  }

  /** Carries out what an event could not settle itself. */
  follow(followUp: RunFollowUp): void {
    if (followUp.kind === 'reload') {
      this.reload(followUp.sessionId);
      return;
    }
    void this.attach(followUp.sessionId, {
      runId: followUp.runId,
      afterSeq: followUp.afterSeq,
    });
  }

  /**
   * Asks the server what became of the Session's run, and repairs the view from
   * its answer. A subscription already under way is joined, not repeated.
   */
  attach(sessionId: string, cursor?: RunCursor): Promise<void> {
    const underWay = this.inFlight.get(sessionId);
    if (underWay) {
      return underWay.done;
    }
    const token = {};
    // Registered before the ask, so an answer however prompt finds it.
    const done = Promise.resolve().then(() =>
      this.ask(sessionId, cursor, token),
    );
    this.inFlight.set(sessionId, { token, done });
    return done;
  }

  /** Resolves once the Session's subscription under way, if any, is applied. */
  settled(sessionId: string): Promise<void> {
    return this.inFlight.get(sessionId)?.done ?? Promise.resolve();
  }

  /** Drops a Session's subscription under way, so its answer is not applied. */
  forget(sessionId: string): void {
    this.inFlight.delete(sessionId);
  }

  reset(): void {
    this.inFlight.clear();
  }

  /**
   * Asks what became of the Session's run. The answer is applied as its frame
   * is read: read together with a later event of the run, it still lands first,
   * as it was sent first. Nothing is repaired on a guess when it goes
   * unanswered.
   */
  private async ask(
    sessionId: string,
    cursor: RunCursor | undefined,
    token: object,
  ): Promise<void> {
    const effective = cursor ?? cursorFor(this.host.getState(), sessionId);
    try {
      await this.host.subscribe(sessionId, effective, (answer) =>
        this.take(sessionId, token, answer),
      );
    } catch {
      // The next event with a gap, or the next reconnection, asks again.
      this.retire(sessionId, token);
    }
  }

  /**
   * Applies an answer, provided the subscription it answers is still under
   * way.
   */
  private take(sessionId: string, token: object, result: SubscribeResult): void {
    // Retired first: the answer may ask for the Session's messages, which must
    // not wait on this very subscription.
    if (this.retire(sessionId, token)) {
      this.apply(sessionId, result);
    }
  }

  /**
   * Whether the subscription under way for the Session is this one, which from
   * here on is no longer under way.
   */
  private retire(sessionId: string, token: object): boolean {
    const mine = this.inFlight.get(sessionId)?.token === token;
    if (mine) {
      this.inFlight.delete(sessionId);
    }
    return mine;
  }

  private apply(sessionId: string, result: SubscribeResult): void {
    switch (result.mode) {
      case 'replay':
        this.syncPending(sessionId, result.pendingMessage ?? null);
        return;
      case 'resume':
        this.adopt(sessionId, result.run);
        return;
      case 'snapshot':
        this.syncPending(sessionId, result.pendingMessage ?? null);
        this.realign(sessionId, result);
    }
  }

  private syncPending(
    sessionId: string,
    pendingMessage: NonNullable<ChatRunSnapshot['pendingMessage']> | null,
  ): void {
    const state = this.host.getState();
    const current = state.pendingMessageBySessionId[sessionId] ?? null;
    if (current === null && pendingMessage === null) {
      return;
    }
    this.host.apply(pendingUpdated(state, { sessionId, pendingMessage }));
  }

  /**
   * Takes over a run from its whole state, as the events before its `seq` are
   * not resent.
   */
  private adopt(sessionId: string, snapshot: ChatRunSnapshot): void {
    const state = this.host.getState();
    const followed = state.activeRunBySessionId[sessionId];
    const run = activeRunFromSnapshot(snapshot);
    const pendingPatch = pendingUpdated(state, {
      sessionId,
      pendingMessage: snapshot.pendingMessage ?? null,
    });
    this.host.apply({
      ...pendingPatch,
      activeRunBySessionId: { ...state.activeRunBySessionId, [sessionId]: run },
      messagesBySessionId: withMessages(
        state.messagesBySessionId,
        sessionId,
        appendOnce(messagesOf(state, sessionId), run.prompt),
      ),
      chatErrorBySessionId: { ...state.chatErrorBySessionId, [sessionId]: null },
    });
    // Behind either way: another run was being followed, or none was and the
    // messages were read on an earlier connection.
    const messagesBehind =
      followed !== undefined
        ? followed.runId !== run.runId
        : !this.host.isCurrent(sessionId);
    if (messagesBehind) {
      this.reload(sessionId);
    }
  }

  /**
   * Lets go of the run a `snapshot` answer says is no longer going, then
   * rereads the Session's messages wherever they could be behind.
   */
  private realign(sessionId: string, snapshot: SnapshotAnswer): void {
    const { activeRunBySessionId, chatErrorBySessionId } = this.host.getState();
    const followed = activeRunBySessionId[sessionId];
    if (followed === undefined && this.host.isCurrent(sessionId)) {
      // Nothing is being followed, and nothing has changed since the messages
      // were last read.
      return;
    }
    const missedEnd =
      followed !== undefined &&
      (snapshot.runId === null || snapshot.runId === followed.runId);
    this.host.apply({
      activeRunBySessionId: omitKeys(activeRunBySessionId, [sessionId]),
      ...(missedEnd && snapshot.status === 'failed'
        ? {
            chatErrorBySessionId: {
              ...chatErrorBySessionId,
              [sessionId]: INTERRUPTED_REPLY_MESSAGE,
            },
          }
        : {}),
    });
    this.reload(sessionId);
  }

  /**
   * Reads the Session's messages whole. A failed read is retried by the next
   * attempt.
   */
  private reload(sessionId: string): void {
    void this.host.readSessionMessages(sessionId).catch(() => undefined);
  }
}

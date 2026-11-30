import type {
  ChatRunEventName,
  ChatRunStatus,
  WsEventMap,
} from '@bots/protocol';

/**
 * A run-scoped event paired with its payload, ready to be buffered or
 * published.
 */
export type ChatRunEnvelope = {
  [E in ChatRunEventName]: {
    readonly event: E;
    readonly payload: WsEventMap[E];
  };
}[ChatRunEventName];

export interface BufferedRunEvent {
  readonly seq: number;
  readonly envelope: ChatRunEnvelope;
}

/**
 * Append-only, bounded, contiguous window over the events of one run, numbered
 * from 1. Once the window overflows its oldest events are evicted and exact
 * replay from before the new first event is no longer possible.
 */
export class RunBuffer {
  private lastSeqValue = 0;
  private readonly events: BufferedRunEvent[] = [];

  constructor(private readonly capacity: number) {}

  /** `seq` of the oldest event still held. */
  get firstSeq(): number {
    return this.events[0]?.seq ?? this.lastSeqValue + 1;
  }

  get lastSeq(): number {
    return this.lastSeqValue;
  }

  push(envelope: ChatRunEnvelope): BufferedRunEvent {
    this.lastSeqValue += 1;
    const event: BufferedRunEvent = { seq: this.lastSeqValue, envelope };
    this.events.push(event);
    if (this.events.length > this.capacity) {
      this.events.shift();
    }
    return event;
  }

  /** The events after `afterSeq`, or `null` if the window starts past them. */
  sliceAfter(afterSeq: number): BufferedRunEvent[] | null {
    if (afterSeq + 1 < this.firstSeq) {
      return null;
    }
    return this.events.slice(Math.max(afterSeq + 1 - this.firstSeq, 0));
  }

  /** The whole run; `null` once its first events have been evicted. */
  sliceAll(): BufferedRunEvent[] | null {
    return this.firstSeq === 1 ? [...this.events] : null;
  }
}

export interface RunLogEntry {
  readonly runId: string;
  readonly buffer: RunBuffer;
  readonly status: ChatRunStatus;
  readonly finishedAt: number | null;
}

/** The two runs a Session's subscribers can still catch up with from memory. */
export interface SessionRunLog {
  readonly previous: RunLogEntry | null;
  readonly latest: RunLogEntry | null;
}

type TerminalRunStatus = Exclude<ChatRunStatus, 'running'>;

/**
 * Per-Session memory of recent run events, kept so a reconnecting subscriber can
 * be answered from memory instead of from the transcript.
 */
export class RunEventLog {
  private readonly logsBySession = new Map<string, SessionRunLog>();

  constructor(private readonly bufferCapacity: number) {}

  /** Opens a starting run's log, whose predecessor becomes `previous`. */
  begin(sessionId: string, runId: string): RunBuffer {
    const buffer = new RunBuffer(this.bufferCapacity);
    const current = this.logsBySession.get(sessionId);
    this.logsBySession.set(sessionId, {
      previous: current?.latest ?? null,
      latest: { runId, buffer, status: 'running', finishedAt: null },
    });
    return buffer;
  }

  finish(
    sessionId: string,
    runId: string,
    status: TerminalRunStatus,
    now: number,
  ): void {
    const log = this.logsBySession.get(sessionId);
    if (!log?.latest || log.latest.runId !== runId) {
      return;
    }
    this.logsBySession.set(sessionId, {
      ...log,
      latest: { ...log.latest, status, finishedAt: now },
    });
  }

  get(sessionId: string): SessionRunLog | null {
    return this.logsBySession.get(sessionId) ?? null;
  }

  /** Forgets the runs that ended before `retentionMs` ago. */
  prune(now: number, retentionMs: number): void {
    for (const [sessionId, log] of this.logsBySession) {
      if (hasExpired(log.latest, now, retentionMs)) {
        this.logsBySession.delete(sessionId);
      } else if (hasExpired(log.previous, now, retentionMs)) {
        this.logsBySession.set(sessionId, { ...log, previous: null });
      }
    }
  }
}

function hasExpired(
  entry: RunLogEntry | null,
  now: number,
  retentionMs: number,
): boolean {
  return (
    entry !== null &&
    entry.finishedAt !== null &&
    now - entry.finishedAt >= retentionMs
  );
}

export type RunReplayPlan =
  | {
      readonly kind: 'replay';
      readonly frames: readonly BufferedRunEvent[];
      readonly runId: string;
      readonly toSeq: number;
      readonly active: boolean;
    }
  | { readonly kind: 'resume'; readonly runId: string }
  | {
      readonly kind: 'snapshot';
      readonly runId: string | null;
      readonly status: ChatRunStatus | null;
    }
  | { readonly kind: 'unknown' };

/** Identifies the last run event a subscriber has already applied. */
export interface RunCursor {
  readonly runId?: string;
  readonly afterSeq?: number;
}

/**
 * Decides how a subscriber holding `cursor` catches up with a Session's runs.
 * A cursor is answered with exactly the events that follow it; anything else
 * gets the lossless state of the active run, or is told to realign with the
 * persisted transcript.
 */
export function planRunReplay(
  log: SessionRunLog | null,
  cursor: RunCursor,
): RunReplayPlan {
  const latest = log?.latest;
  if (!log || !latest) {
    return { kind: 'unknown' };
  }

  const frames = missedFrames(log, cursor);
  const last = frames?.[frames.length - 1];
  if (frames && last) {
    return {
      kind: 'replay',
      frames,
      runId: last.envelope.payload.runId,
      toSeq: last.seq,
      active: latest.status === 'running',
    };
  }
  return latest.status === 'running'
    ? { kind: 'resume', runId: latest.runId }
    : { kind: 'snapshot', runId: latest.runId, status: latest.status };
}

function missedFrames(
  log: SessionRunLog,
  cursor: RunCursor,
): readonly BufferedRunEvent[] | null {
  const { previous, latest } = log;
  if (!latest) {
    return null;
  }

  // The cursor names the run before the current one: resend what the caller
  // missed of it, then the current run from its first event.
  if (cursor.runId !== undefined && previous?.runId === cursor.runId) {
    const missed =
      cursor.afterSeq === undefined
        ? previous.buffer.sliceAll()
        : previous.buffer.sliceAfter(cursor.afterSeq);
    const current = latest.buffer.sliceAll();
    return missed !== null && current !== null ? [...missed, ...current] : null;
  }

  if (cursor.afterSeq === undefined || cursor.runId !== latest.runId) {
    return null;
  }
  return latest.buffer.sliceAfter(cursor.afterSeq);
}

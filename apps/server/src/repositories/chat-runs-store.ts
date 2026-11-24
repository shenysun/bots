import { and, eq, inArray, isNull, lt } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { ChatRunStatusSchema, type ChatRunStatus } from '@bots/protocol';
import { botsChatRuns, botsThreads } from '../db/schema.js';

/**
 * Durable state of one inference turn. A `running` record is the Thread's
 * concurrency lock: it exists only while `ownerInstanceId` heartbeats it.
 */
export interface ChatRunRecord {
  id: string;
  threadId: string;
  botId: string;
  userId: string;
  clientMessageId: string | null;
  status: ChatRunStatus;
  ownerInstanceId: string;
  heartbeatAt: Date;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: Date;
  completedAt: Date | null;
}

export interface ClaimChatRunInput {
  runId: string;
  threadId: string;
  botId: string;
  userId: string;
  clientMessageId: string | null;
  ownerInstanceId: string;
  now: Date;
}

export type ClaimChatRunResult =
  | { outcome: 'claimed'; run: ChatRunRecord }
  | { outcome: 'duplicate'; run: ChatRunRecord }
  | { outcome: 'busy'; run: ChatRunRecord }
  | { outcome: 'not_found' };

export interface FinishChatRunInput {
  status: Exclude<ChatRunStatus, 'running'>;
  errorCode?: string;
  errorMessage?: string;
  now?: Date;
}

export interface FailStaleChatRunsInput {
  staleBefore: Date;
  now: Date;
  errorCode: string;
  errorMessage: string;
}

export interface ChatRunStore {
  /**
   * Atomically takes the Thread's lock by inserting its single `running`
   * record. `duplicate` answers a resend of a known `clientMessageId` with the
   * original run; `busy` refuses a second run while one is still running;
   * `not_found` means the Thread does not exist for that user.
   */
  claimChatRun(input: ClaimChatRunInput): Promise<ClaimChatRunResult>;
  findChatRunById(runId: string): Promise<ChatRunRecord | null>;
  findRunningChatRunByThreadId(
    threadId: string,
  ): Promise<ChatRunRecord | null>;
  /** Ends a `running` record; a record already ended is left untouched. */
  finishChatRun(runId: string, input: FinishChatRunInput): Promise<void>;
  touchChatRunHeartbeats(
    runIds: readonly string[],
    heartbeatAt: Date,
  ): Promise<void>;
  /**
   * Fails every `running` record whose heartbeat is older than `staleBefore`.
   */
  failStaleChatRuns(input: FailStaleChatRunsInput): Promise<ChatRunRecord[]>;
}

function toChatRunRecord(row: typeof botsChatRuns.$inferSelect): ChatRunRecord {
  const status = ChatRunStatusSchema.safeParse(row.status);
  return {
    id: row.id,
    threadId: row.threadId,
    botId: row.botId,
    userId: row.userId,
    clientMessageId: row.clientMessageId ?? null,
    status: status.success ? status.data : 'failed',
    ownerInstanceId: row.ownerInstanceId,
    heartbeatAt: row.heartbeatAt,
    errorCode: row.errorCode ?? null,
    errorMessage: row.errorMessage ?? null,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
  };
}

/** A transaction over the chat runs tables, as `transaction` hands one out. */
type RunTransaction = Parameters<
  Parameters<MySql2Database['transaction']>[0]
>[0];

const RUNNING = 'running' as const;

/** The record a run starts out as: the Thread's lock, held by its owner. */
function runningChatRunRecord(input: ClaimChatRunInput): ChatRunRecord {
  return {
    id: input.runId,
    threadId: input.threadId,
    botId: input.botId,
    userId: input.userId,
    clientMessageId: input.clientMessageId,
    status: RUNNING,
    ownerInstanceId: input.ownerInstanceId,
    heartbeatAt: input.now,
    errorCode: null,
    errorMessage: null,
    startedAt: input.now,
    completedAt: null,
  };
}

/**
 * Locks the Thread's row for the rest of the transaction, which holds claims
 * on it one at a time. `false` once the Thread is not the user's.
 */
async function lockThread(
  tx: RunTransaction,
  input: ClaimChatRunInput,
): Promise<boolean> {
  const threadRows = await tx
    .select({ id: botsThreads.id })
    .from(botsThreads)
    .where(
      and(
        eq(botsThreads.id, input.threadId),
        eq(botsThreads.userId, input.userId),
        isNull(botsThreads.deletedAt),
      ),
    )
    .for('update')
    .limit(1);
  return threadRows[0] !== undefined;
}

/** The run a `clientMessageId` already started on the Thread, if any. */
async function findChatRunOfMessage(
  tx: RunTransaction,
  threadId: string,
  clientMessageId: string,
): Promise<ChatRunRecord | null> {
  const rows = await tx
    .select()
    .from(botsChatRuns)
    .where(
      and(
        eq(botsChatRuns.threadId, threadId),
        eq(botsChatRuns.clientMessageId, clientMessageId),
      ),
    )
    .limit(1);
  return rows[0] ? toChatRunRecord(rows[0]) : null;
}

/** The condition of a record still going on a Thread. */
const runningOn = (threadId: string) =>
  and(eq(botsChatRuns.threadId, threadId), eq(botsChatRuns.status, RUNNING));

/** The run still going on the Thread, if any. */
async function findRunningChatRun(
  tx: RunTransaction,
  threadId: string,
): Promise<ChatRunRecord | null> {
  const rows = await tx
    .select()
    .from(botsChatRuns)
    .where(runningOn(threadId))
    .limit(1);
  return rows[0] ? toChatRunRecord(rows[0]) : null;
}

export class MySqlChatRunStore implements ChatRunStore {
  private readonly db: MySql2Database;

  constructor(db: MySql2Database) {
    this.db = db;
  }

  async claimChatRun(input: ClaimChatRunInput): Promise<ClaimChatRunResult> {
    return this.db.transaction(
      async (tx) => {
        // Locked first, the Thread row keeps the running check and the insert
        // below from interleaving with another claim on the Thread.
        if (!(await lockThread(tx, input))) {
          return { outcome: 'not_found' };
        }
        const duplicate =
          input.clientMessageId === null
            ? null
            : await findChatRunOfMessage(
                tx,
                input.threadId,
                input.clientMessageId,
              );
        if (duplicate) {
          return { outcome: 'duplicate', run: duplicate };
        }
        const running = await findRunningChatRun(tx, input.threadId);
        if (running) {
          return { outcome: 'busy', run: running };
        }
        const record = runningChatRunRecord(input);
        await tx.insert(botsChatRuns).values(record);
        return { outcome: 'claimed', run: record };
      },
      { isolationLevel: 'read committed' },
    );
  }

  async findChatRunById(runId: string): Promise<ChatRunRecord | null> {
    const rows = await this.db
      .select()
      .from(botsChatRuns)
      .where(eq(botsChatRuns.id, runId))
      .limit(1);
    return rows[0] ? toChatRunRecord(rows[0]) : null;
  }

  async findRunningChatRunByThreadId(
    threadId: string,
  ): Promise<ChatRunRecord | null> {
    const rows = await this.db
      .select()
      .from(botsChatRuns)
      .where(runningOn(threadId))
      .limit(1);
    return rows[0] ? toChatRunRecord(rows[0]) : null;
  }

  async finishChatRun(runId: string, input: FinishChatRunInput): Promise<void> {
    const live = and(
      eq(botsChatRuns.id, runId),
      eq(botsChatRuns.status, RUNNING),
    );
    await this.db
      .update(botsChatRuns)
      .set({
        status: input.status,
        errorCode: input.errorCode ?? null,
        errorMessage: input.errorMessage ?? null,
        completedAt: input.now ?? new Date(),
      })
      .where(live);
  }

  async touchChatRunHeartbeats(
    runIds: readonly string[],
    heartbeatAt: Date,
  ): Promise<void> {
    if (runIds.length === 0) {
      return;
    }
    const live = and(
      inArray(botsChatRuns.id, [...runIds]),
      eq(botsChatRuns.status, RUNNING),
    );
    await this.db.update(botsChatRuns).set({ heartbeatAt }).where(live);
  }

  async failStaleChatRuns(
    input: FailStaleChatRunsInput,
  ): Promise<ChatRunRecord[]> {
    return this.db.transaction(
      async (tx) => {
        // Locking reads keep two sweepers, or a sweeper and a finishing run,
        // from acting on the same record.
        const staleRows = await tx
          .select()
          .from(botsChatRuns)
          .where(
            and(
              eq(botsChatRuns.status, RUNNING),
              lt(botsChatRuns.heartbeatAt, input.staleBefore),
            ),
          )
          .for('update');
        if (staleRows.length === 0) {
          return [];
        }

        await tx
          .update(botsChatRuns)
          .set({
            status: 'failed',
            errorCode: input.errorCode,
            errorMessage: input.errorMessage,
            completedAt: input.now,
          })
          .where(inArray(botsChatRuns.id, staleRows.map((row) => row.id)));

        return staleRows.map((row) => ({
          ...toChatRunRecord(row),
          status: 'failed',
          errorCode: input.errorCode,
          errorMessage: input.errorMessage,
          completedAt: input.now,
        }));
      },
      { isolationLevel: 'read committed' },
    );
  }
}

export class InMemoryChatRunStore implements ChatRunStore {
  private readonly recordsById = new Map<string, ChatRunRecord>();

  constructor(
    private readonly threadExists: (
      threadId: string,
      userId: string,
    ) => Promise<boolean>,
  ) {}

  async claimChatRun(input: ClaimChatRunInput): Promise<ClaimChatRunResult> {
    if (!(await this.threadExists(input.threadId, input.userId))) {
      return { outcome: 'not_found' };
    }

    const records = [...this.recordsById.values()];
    const duplicate =
      input.clientMessageId === null
        ? undefined
        : records.find(
            (record) =>
              record.threadId === input.threadId &&
              record.clientMessageId === input.clientMessageId,
          );
    if (duplicate) {
      return { outcome: 'duplicate', run: { ...duplicate } };
    }

    const running = this.findByThread(input.threadId).find(isRunning);
    if (running) {
      return { outcome: 'busy', run: { ...running } };
    }

    const record = runningChatRunRecord(input);
    this.recordsById.set(record.id, record);
    return { outcome: 'claimed', run: { ...record } };
  }

  async findChatRunById(runId: string): Promise<ChatRunRecord | null> {
    const record = this.recordsById.get(runId);
    return record ? { ...record } : null;
  }

  async findRunningChatRunByThreadId(
    threadId: string,
  ): Promise<ChatRunRecord | null> {
    const running = this.findByThread(threadId).find(isRunning);
    return running ? { ...running } : null;
  }

  async finishChatRun(runId: string, input: FinishChatRunInput): Promise<void> {
    const record = this.recordsById.get(runId);
    if (!record || record.status !== RUNNING) {
      return;
    }
    this.recordsById.set(runId, {
      ...record,
      status: input.status,
      errorCode: input.errorCode ?? null,
      errorMessage: input.errorMessage ?? null,
      completedAt: input.now ?? new Date(),
    });
  }

  async touchChatRunHeartbeats(
    runIds: readonly string[],
    heartbeatAt: Date,
  ): Promise<void> {
    for (const runId of runIds) {
      const record = this.recordsById.get(runId);
      if (record && record.status === RUNNING) {
        this.recordsById.set(runId, { ...record, heartbeatAt });
      }
    }
  }

  async failStaleChatRuns(
    input: FailStaleChatRunsInput,
  ): Promise<ChatRunRecord[]> {
    const failed: ChatRunRecord[] = [];
    for (const record of this.recordsById.values()) {
      if (record.status === RUNNING && record.heartbeatAt < input.staleBefore) {
        const recovered: ChatRunRecord = {
          ...record,
          status: 'failed',
          errorCode: input.errorCode,
          errorMessage: input.errorMessage,
          completedAt: input.now,
        };
        this.recordsById.set(record.id, recovered);
        failed.push({ ...recovered });
      }
    }
    return failed;
  }

  private findByThread(threadId: string): ChatRunRecord[] {
    return [...this.recordsById.values()].filter(
      (record) => record.threadId === threadId,
    );
  }
}

function isRunning(record: ChatRunRecord): boolean {
  return record.status === RUNNING;
}

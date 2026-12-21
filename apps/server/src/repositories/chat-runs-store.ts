import { and, eq, inArray, isNull, lt } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { ChatRunStatusSchema, type ChatRunStatus } from '@bots/protocol';
import { botsBots, botsChatRuns, botsGroups } from '../db/schema.js';

/**
 * Durable state of one inference turn. A `running` record is the Session's
 * concurrency lock: it exists only while `ownerInstanceId` heartbeats it.
 */
export interface ChatRunRecord {
  id: string;
  sessionId: string;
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
  sessionId: string;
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
   * Atomically takes the Session's lock by inserting its single `running`
   * record. `duplicate` answers a resend of a known `clientMessageId` with the
   * original run; `busy` refuses a second run while one is still running;
   * `not_found` means the Session does not exist for that user.
   */
  claimChatRun(input: ClaimChatRunInput): Promise<ClaimChatRunResult>;
  findChatRunById(runId: string): Promise<ChatRunRecord | null>;
  findChatRunByClientMessageId(
    sessionId: string,
    clientMessageId: string,
  ): Promise<ChatRunRecord | null>;
  findRunningChatRunBySessionId(
    sessionId: string,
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
    sessionId: row.sessionId,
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

/** The record a run starts out as: the Session's lock, held by its owner. */
function runningChatRunRecord(input: ClaimChatRunInput): ChatRunRecord {
  return {
    id: input.runId,
    sessionId: input.sessionId,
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
 * Locks the Session's owner row (Bot or Group) for the rest of the transaction,
 * which holds claims on it one at a time. `false` when the Session is not the
 * user's.
 */
async function lockSession(
  tx: RunTransaction,
  input: ClaimChatRunInput,
): Promise<boolean> {
  const botRows = await tx
    .select({ id: botsBots.id })
    .from(botsBots)
    .where(
      and(
        eq(botsBots.id, input.sessionId),
        eq(botsBots.userId, input.userId),
        isNull(botsBots.deletedAt),
      ),
    )
    .for('update')
    .limit(1);
  if (botRows[0] !== undefined) {
    return true;
  }
  const groupRows = await tx
    .select({ id: botsGroups.id })
    .from(botsGroups)
    .where(
      and(
        eq(botsGroups.id, input.sessionId),
        eq(botsGroups.userId, input.userId),
        isNull(botsGroups.deletedAt),
      ),
    )
    .for('update')
    .limit(1);
  return groupRows[0] !== undefined;
}

/** The run a `clientMessageId` already started on the Session, if any. */
async function findChatRunOfMessage(
  tx: RunTransaction,
  sessionId: string,
  clientMessageId: string,
): Promise<ChatRunRecord | null> {
  const rows = await tx
    .select()
    .from(botsChatRuns)
    .where(
      and(
        eq(botsChatRuns.sessionId, sessionId),
        eq(botsChatRuns.clientMessageId, clientMessageId),
      ),
    )
    .limit(1);
  return rows[0] ? toChatRunRecord(rows[0]) : null;
}

/** The condition of a record still going on a Session. */
const runningOn = (sessionId: string) =>
  and(eq(botsChatRuns.sessionId, sessionId), eq(botsChatRuns.status, RUNNING));

/** The run still going on the Session, if any. */
async function findRunningChatRun(
  tx: RunTransaction,
  sessionId: string,
): Promise<ChatRunRecord | null> {
  const rows = await tx
    .select()
    .from(botsChatRuns)
    .where(runningOn(sessionId))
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
        if (!(await lockSession(tx, input))) {
          return { outcome: 'not_found' };
        }
        const duplicate =
          input.clientMessageId === null
            ? null
            : await findChatRunOfMessage(
                tx,
                input.sessionId,
                input.clientMessageId,
              );
        if (duplicate) {
          return { outcome: 'duplicate', run: duplicate };
        }
        const running = await findRunningChatRun(tx, input.sessionId);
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

  async findChatRunByClientMessageId(
    sessionId: string,
    clientMessageId: string,
  ): Promise<ChatRunRecord | null> {
    const rows = await this.db
      .select()
      .from(botsChatRuns)
      .where(
        and(
          eq(botsChatRuns.sessionId, sessionId),
          eq(botsChatRuns.clientMessageId, clientMessageId),
        ),
      )
      .limit(1);
    return rows[0] ? toChatRunRecord(rows[0]) : null;
  }

  async findRunningChatRunBySessionId(
    sessionId: string,
  ): Promise<ChatRunRecord | null> {
    const rows = await this.db
      .select()
      .from(botsChatRuns)
      .where(runningOn(sessionId))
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
    private readonly sessionExists: (
      sessionId: string,
      userId: string,
    ) => Promise<boolean>,
  ) {}

  async claimChatRun(input: ClaimChatRunInput): Promise<ClaimChatRunResult> {
    if (!(await this.sessionExists(input.sessionId, input.userId))) {
      return { outcome: 'not_found' };
    }

    const records = [...this.recordsById.values()];
    const duplicate =
      input.clientMessageId === null
        ? undefined
        : records.find(
            (record) =>
              record.sessionId === input.sessionId &&
              record.clientMessageId === input.clientMessageId,
          );
    if (duplicate) {
      return { outcome: 'duplicate', run: { ...duplicate } };
    }

    const running = this.findBySession(input.sessionId).find(isRunning);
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

  async findChatRunByClientMessageId(
    sessionId: string,
    clientMessageId: string,
  ): Promise<ChatRunRecord | null> {
    for (const record of this.recordsById.values()) {
      if (
        record.sessionId === sessionId &&
        record.clientMessageId === clientMessageId
      ) {
        return { ...record };
      }
    }
    return null;
  }

  async findRunningChatRunBySessionId(
    sessionId: string,
  ): Promise<ChatRunRecord | null> {
    const running = this.findBySession(sessionId).find(isRunning);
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

  private findBySession(sessionId: string): ChatRunRecord[] {
    return [...this.recordsById.values()].filter(
      (record) => record.sessionId === sessionId,
    );
  }
}

function isRunning(record: ChatRunRecord): boolean {
  return record.status === RUNNING;
}

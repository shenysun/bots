import { randomUUID } from 'node:crypto';
import { and, count, desc, eq, gte, inArray, lt, lte } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import type {
  ActivityItem,
  ActivityItemStatus,
  ActivityTriggerKind,
  RoutineTargetType,
} from '@bots/protocol';
import { botsRoutineRuns, botsRoutines, botsUsers } from '../db/schema.js';
import {
  MAX_ROUTINE_RUN_HISTORY_PER_USER,
  ROUTINE_RUN_HISTORY_RETENTION_MS,
  truncateRoutineRunText,
  type ConsumeAutomaticRunQuotaInput,
  type ConsumeAutomaticRunQuotaResult,
  type FinishRoutineRunInput,
  type RecordRoutineRunInput,
} from './routine-types.js';

type Tx = Parameters<Parameters<MySql2Database['transaction']>[0]>[0];
type DbOrTx = Tx | MySql2Database;

function mapActivityItem(
  row: typeof botsRoutineRuns.$inferSelect,
  routineName: string | null,
): ActivityItem {
  return {
    id: row.id,
    routineId: row.routineId,
    routineName: routineName ?? 'Routine',
    triggerKind: row.triggerKind as ActivityTriggerKind,
    status: (row.status as ActivityItemStatus | null) ?? 'succeeded',
    chatRunId: row.chatRunId ?? null,
    targetType: (row.targetType as RoutineTargetType | null) ?? null,
    targetId: row.targetId ?? null,
    summary: row.summary ?? null,
    errorMessage: row.errorMessage ?? null,
    triggeredAt: row.triggeredAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    durationMs: row.durationMs ?? null,
  };
}

async function findActivityItemById(
  db: DbOrTx,
  routineRunId: string,
): Promise<ActivityItem | null> {
  const rows = await db
    .select({
      run: botsRoutineRuns,
      routineName: botsRoutines.name,
    })
    .from(botsRoutineRuns)
    .leftJoin(botsRoutines, eq(botsRoutineRuns.routineId, botsRoutines.id))
    .where(eq(botsRoutineRuns.id, routineRunId))
    .limit(1);
  const first = rows[0];
  return first ? mapActivityItem(first.run, first.routineName) : null;
}

async function pruneRoutineRunsTx(
  tx: Tx,
  userId: string,
  now: Date,
): Promise<void> {
  const retentionCutoff = new Date(
    now.getTime() - ROUTINE_RUN_HISTORY_RETENTION_MS,
  );
  await tx
    .delete(botsRoutineRuns)
    .where(
      and(
        eq(botsRoutineRuns.userId, userId),
        lt(botsRoutineRuns.triggeredAt, retentionCutoff),
      ),
    );

  const overflowRows = await tx
    .select({ id: botsRoutineRuns.id })
    .from(botsRoutineRuns)
    .where(eq(botsRoutineRuns.userId, userId))
    .orderBy(desc(botsRoutineRuns.triggeredAt), desc(botsRoutineRuns.id))
    .offset(MAX_ROUTINE_RUN_HISTORY_PER_USER)
    .limit(500);
  if (overflowRows.length > 0) {
    await tx.delete(botsRoutineRuns).where(
      inArray(
        botsRoutineRuns.id,
        overflowRows.map((row) => row.id),
      ),
    );
  }
}

export async function tryConsumeAutomaticRunQuotaMysql(
  db: MySql2Database,
  input: ConsumeAutomaticRunQuotaInput,
): Promise<ConsumeAutomaticRunQuotaResult> {
  const cutoff = new Date(input.now.getTime() - input.windowMs);
  return db.transaction(
    async (tx) => {
      await tx
        .select({ id: botsUsers.id })
        .from(botsUsers)
        .where(eq(botsUsers.id, input.userId))
        .for('update')
        .limit(1);

      const countRows = await tx
        .select({ total: count() })
        .from(botsRoutineRuns)
        .where(
          and(
            eq(botsRoutineRuns.userId, input.userId),
            eq(botsRoutineRuns.countedTowardQuota, true),
            gte(botsRoutineRuns.triggeredAt, cutoff),
          ),
        );
      if (Number(countRows[0]?.total ?? 0) >= input.maxRuns) {
        return { allowed: false };
      }

      const id = randomUUID();
      await tx.insert(botsRoutineRuns).values({
        id,
        routineId: input.routineId,
        userId: input.userId,
        triggerKind: input.triggerKind,
        countedTowardQuota: true,
        status: 'running',
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        triggeredAt: input.now,
      });
      await pruneRoutineRunsTx(tx, input.userId, input.now);
      return { allowed: true, routineRunId: id };
    },
    { isolationLevel: 'read committed' },
  );
}

export async function recordRoutineRunMysql(
  db: MySql2Database,
  input: RecordRoutineRunInput,
): Promise<ActivityItem> {
  const id = input.id ?? randomUUID();
  const finishedAt = input.finishedAt ?? null;
  const durationMs =
    input.durationMs !== undefined
      ? input.durationMs
      : finishedAt
        ? Math.max(0, finishedAt.getTime() - input.triggeredAt.getTime())
        : null;

  await db.transaction(
    async (tx) => {
      await tx.insert(botsRoutineRuns).values({
        id,
        routineId: input.routineId,
        userId: input.userId,
        triggerKind: input.triggerKind,
        countedTowardQuota: input.countedTowardQuota,
        status: input.status,
        chatRunId: input.chatRunId ?? null,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        summary: truncateRoutineRunText(input.summary),
        errorMessage: truncateRoutineRunText(input.errorMessage),
        triggeredAt: input.triggeredAt,
        finishedAt,
        durationMs,
      });
      await pruneRoutineRunsTx(tx, input.userId, input.triggeredAt);
    },
    { isolationLevel: 'read committed' },
  );

  const item = await findActivityItemById(db, id);
  if (!item) {
    throw new Error(`Failed to reload recorded routine run ${id}`);
  }
  return item;
}

export async function finishRoutineRunMysql(
  db: MySql2Database,
  routineRunId: string,
  input: FinishRoutineRunInput,
): Promise<ActivityItem | null> {
  const existingRows = await db
    .select({ triggeredAt: botsRoutineRuns.triggeredAt })
    .from(botsRoutineRuns)
    .where(eq(botsRoutineRuns.id, routineRunId))
    .limit(1);
  const existing = existingRows[0];
  if (!existing) {
    return null;
  }
  const durationMs =
    input.durationMs !== undefined
      ? input.durationMs
      : Math.max(0, input.finishedAt.getTime() - existing.triggeredAt.getTime());

  await db
    .update(botsRoutineRuns)
    .set({
      status: input.status,
      ...(input.chatRunId !== undefined ? { chatRunId: input.chatRunId } : {}),
      ...(input.targetType !== undefined
        ? { targetType: input.targetType }
        : {}),
      ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
      ...(input.summary !== undefined
        ? { summary: truncateRoutineRunText(input.summary) }
        : {}),
      ...(input.errorMessage !== undefined
        ? { errorMessage: truncateRoutineRunText(input.errorMessage) }
        : {}),
      finishedAt: input.finishedAt,
      durationMs,
    })
    .where(eq(botsRoutineRuns.id, routineRunId));

  return findActivityItemById(db, routineRunId);
}

export async function listRecentRoutineRunsByUserMysql(
  db: MySql2Database,
  userId: string,
  limit = 50,
  status?: ActivityItemStatus,
): Promise<ActivityItem[]> {
  const boundedLimit = Math.max(
    1,
    Math.min(limit, MAX_ROUTINE_RUN_HISTORY_PER_USER),
  );
  const retentionCutoff = new Date(
    Date.now() - ROUTINE_RUN_HISTORY_RETENTION_MS,
  );
  const conditions = [
    eq(botsRoutineRuns.userId, userId),
    gte(botsRoutineRuns.triggeredAt, retentionCutoff),
  ];
  if (status) {
    conditions.push(eq(botsRoutineRuns.status, status));
  }

  const rows = await db
    .select({
      run: botsRoutineRuns,
      routineName: botsRoutines.name,
    })
    .from(botsRoutineRuns)
    .leftJoin(botsRoutines, eq(botsRoutineRuns.routineId, botsRoutines.id))
    .where(and(...conditions))
    .orderBy(desc(botsRoutineRuns.triggeredAt), desc(botsRoutineRuns.id))
    .limit(boundedLimit);

  return rows.map(({ run, routineName }) => mapActivityItem(run, routineName));
}

export async function listRoutineRunsByUserInWindowMysql(
  db: MySql2Database,
  userId: string,
  start: Date,
  end: Date,
  limit = MAX_ROUTINE_RUN_HISTORY_PER_USER,
): Promise<ActivityItem[]> {
  if (start.getTime() > end.getTime()) {
    return [];
  }
  const boundedLimit = Math.max(
    1,
    Math.min(limit, MAX_ROUTINE_RUN_HISTORY_PER_USER),
  );
  const rows = await db
    .select({
      run: botsRoutineRuns,
      routineName: botsRoutines.name,
    })
    .from(botsRoutineRuns)
    .leftJoin(botsRoutines, eq(botsRoutineRuns.routineId, botsRoutines.id))
    .where(
      and(
        eq(botsRoutineRuns.userId, userId),
        gte(botsRoutineRuns.triggeredAt, start),
        lte(botsRoutineRuns.triggeredAt, end),
      ),
    )
    .orderBy(desc(botsRoutineRuns.triggeredAt), desc(botsRoutineRuns.id))
    .limit(boundedLimit);

  return rows.map(({ run, routineName }) => mapActivityItem(run, routineName));
}

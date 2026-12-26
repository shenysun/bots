import { randomUUID } from 'node:crypto';
import {
  and,
  asc,
  count,
  eq,
  isNotNull,
  isNull,
  lte,
} from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import type {
  ActivityItem,
  ActivityItemStatus,
  RoutineLastRunStatus,
  RoutineTargetType,
  RoutineTrigger,
} from '@bots/protocol';
import { botsRoutines, botsUsers } from '../db/schema.js';
import { parseOnceRunAt } from '../routines/schedule.js';
import {
  normalizeMaxStepsInput,
  optionalUsdToSpendCents,
  parseMaxSteps,
  parseModelTier,
  spendCentsToUsd,
} from './mappers.js';
import {
  finishRoutineRunMysql,
  listRecentRoutineRunsByUserMysql,
  listRoutineRunsByUserInWindowMysql,
  recordRoutineRunMysql,
  tryConsumeAutomaticRunQuotaMysql,
} from './mysql-routine-runs.js';
import {
  ActiveRoutineLimitExceededError,
  MAX_ACTIVE_ROUTINES_PER_USER,
  type ClaimScheduledRoutineInput,
  type ConsumeAutomaticRunQuotaInput,
  type ConsumeAutomaticRunQuotaResult,
  type CreateRoutineInput,
  type FinishRoutineRunInput,
  type RecordRoutineOutcomeInput,
  type RecordRoutineRunInput,
  type RotateRoutineWebhookTokenInput,
  type RoutineRecord,
  type RoutineStore,
  type UpdateRoutinePatch,
} from './routine-types.js';

function parseMentionBotIds(raw: string | null): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const ids = parsed.filter((v): v is string => typeof v === 'string' && v.length > 0);
      return ids.length > 0 ? ids : undefined;
    }
  } catch {
    // Ignore corrupted JSON
  }
  return undefined;
}

function serializeMentionBotIds(ids: readonly string[] | undefined): string | null {
  return ids && ids.length > 0 ? JSON.stringify(ids) : null;
}

function mapRow(row: typeof botsRoutines.$inferSelect): RoutineRecord {
  const mentionBotIds = parseMentionBotIds(row.mentionBotIdsJson);
  const trigger: RoutineTrigger =
    row.triggerKind === 'webhook'
      ? {
          kind: 'webhook',
          tokenPrefix: row.webhookTokenPrefix ?? 'rtk_',
        }
      : row.scheduleKind === 'once'
        ? {
            kind: 'schedule',
            scheduleKind: 'once',
            runAt: row.runAt ? row.runAt.toISOString() : '',
            timezone: row.timezone ?? 'UTC',
          }
        : {
            kind: 'schedule',
            scheduleKind: 'cron',
            cron: row.cronExpression ?? '',
            timezone: row.timezone ?? 'UTC',
          };

  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    prompt: row.prompt,
    target: {
      type: row.targetType as RoutineTargetType,
      id: row.targetId,
      ...(mentionBotIds ? { mentionBotIds } : {}),
    },
    modelTier: parseModelTier(row.modelTier),
    maxSteps: parseMaxSteps(row.maxStepsPerRun),
    maxSpendUsd: spendCentsToUsd(row.maxSpendCents),
    trigger,
    webhookTokenHash: row.webhookTokenHash ?? null,
    enabled: row.enabled,
    nextRunAt: row.nextRunAt ? row.nextRunAt.toISOString() : null,
    lastRunAt: row.lastRunAt ? row.lastRunAt.toISOString() : null,
    lastRunStatus: (row.lastRunStatus as RoutineLastRunStatus | null) ?? null,
    lastError: row.lastError ?? null,
    consecutiveFailures: row.consecutiveFailures,
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function triggerToColumns(trigger: RoutineTrigger) {
  if (trigger.kind === 'webhook') {
    return {
      triggerKind: 'webhook',
      scheduleKind: null,
      cronExpression: null,
      runAt: null,
      timezone: null,
      webhookTokenPrefix: trigger.tokenPrefix,
    };
  }
  if (trigger.scheduleKind === 'once') {
    return {
      triggerKind: 'schedule',
      scheduleKind: 'once',
      cronExpression: null,
      runAt: parseOnceRunAt(trigger.runAt, trigger.timezone),
      timezone: trigger.timezone,
      webhookTokenPrefix: null,
    };
  }
  return {
    triggerKind: 'schedule',
    scheduleKind: 'cron',
    cronExpression: trigger.cron,
    runAt: null,
    timezone: trigger.timezone,
    webhookTokenPrefix: null,
  };
}

type Tx = Parameters<Parameters<MySql2Database['transaction']>[0]>[0];
type DbOrTx = Tx | MySql2Database;

async function lockUserForQuotaTx(tx: Tx, userId: string): Promise<void> {
  await tx
    .select({ id: botsUsers.id })
    .from(botsUsers)
    .where(eq(botsUsers.id, userId))
    .for('update')
    .limit(1);
}

async function assertActiveRoutineQuotaTx(
  tx: Tx,
  userId: string,
  options?: { readonly userAlreadyLocked?: boolean },
): Promise<void> {
  if (!options?.userAlreadyLocked) {
    await lockUserForQuotaTx(tx, userId);
  }
  const countRows = await tx
    .select({ total: count() })
    .from(botsRoutines)
    .where(
      and(
        eq(botsRoutines.userId, userId),
        eq(botsRoutines.enabled, true),
        isNull(botsRoutines.deletedAt),
      ),
    );
  if (Number(countRows[0]?.total ?? 0) >= MAX_ACTIVE_ROUTINES_PER_USER) {
    throw new ActiveRoutineLimitExceededError();
  }
}

export async function cascadeDeleteRoutinesByTargetTx(
  dbOrTx: DbOrTx,
  targetType: RoutineTargetType,
  targetId: string,
  userId: string,
  now: Date = new Date(),
): Promise<number> {
  const [result] = await dbOrTx
    .update(botsRoutines)
    .set({
      enabled: false,
      nextRunAt: null,
      deletedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(botsRoutines.userId, userId),
        eq(botsRoutines.targetType, targetType),
        eq(botsRoutines.targetId, targetId),
        isNull(botsRoutines.deletedAt),
      ),
    );
  return result.affectedRows;
}

export class MysqlRoutineStore implements RoutineStore {
  constructor(private readonly db: MySql2Database) {}

  async listRoutinesByUserId(userId: string): Promise<RoutineRecord[]> {
    const rows = await this.db
      .select()
      .from(botsRoutines)
      .where(
        and(eq(botsRoutines.userId, userId), isNull(botsRoutines.deletedAt)),
      )
      .orderBy(asc(botsRoutines.createdAt));
    return rows.map(mapRow);
  }

  async findRoutineById(routineId: string): Promise<RoutineRecord | null> {
    const rows = await this.db
      .select()
      .from(botsRoutines)
      .where(and(eq(botsRoutines.id, routineId), isNull(botsRoutines.deletedAt)))
      .limit(1);
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async findRoutineByIdForUser(
    routineId: string,
    userId: string,
  ): Promise<RoutineRecord | null> {
    const rows = await this.db
      .select()
      .from(botsRoutines)
      .where(
        and(
          eq(botsRoutines.id, routineId),
          eq(botsRoutines.userId, userId),
          isNull(botsRoutines.deletedAt),
        ),
      )
      .limit(1);
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async countActiveRoutinesByUserId(userId: string): Promise<number> {
    const rows = await this.db
      .select({ total: count() })
      .from(botsRoutines)
      .where(
        and(
          eq(botsRoutines.userId, userId),
          eq(botsRoutines.enabled, true),
          isNull(botsRoutines.deletedAt),
        ),
      );
    return Number(rows[0]?.total ?? 0);
  }

  async createRoutine(input: CreateRoutineInput): Promise<RoutineRecord> {
    const enabled = input.enabled ?? true;
    const now = input.now ?? new Date();
    const id = input.id ?? randomUUID();
    const trigCols = triggerToColumns(input.trigger);

    return this.db.transaction(
      async (tx) => {
        if (enabled) {
          await assertActiveRoutineQuotaTx(tx, input.userId);
        }

        const row: typeof botsRoutines.$inferInsert = {
          id,
          userId: input.userId,
          name: input.name.trim(),
          prompt: input.prompt,
          targetType: input.target.type,
          targetId: input.target.id,
          mentionBotIdsJson: serializeMentionBotIds(input.target.mentionBotIds),
          modelTier: input.modelTier ?? null,
          maxStepsPerRun: normalizeMaxStepsInput(input.maxSteps),
          maxSpendCents: optionalUsdToSpendCents(input.maxSpendUsd),
          ...trigCols,
          webhookTokenHash: input.webhookTokenHash ?? null,
          enabled,
          nextRunAt: input.nextRunAt,
          lastRunAt: null,
          lastRunStatus: null,
          lastError: null,
          consecutiveFailures: 0,
          deletedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        await tx.insert(botsRoutines).values(row);
        const inserted = await tx
          .select()
          .from(botsRoutines)
          .where(eq(botsRoutines.id, id))
          .limit(1);
        return mapRow(inserted[0]!);
      },
      { isolationLevel: 'read committed' },
    );
  }

  async updateRoutine(
    routineId: string,
    userId: string,
    patch: UpdateRoutinePatch,
  ): Promise<RoutineRecord | null> {
    const now = patch.now ?? new Date();
    return this.db.transaction(
      async (tx) => {
        // Always lock botsUsers before botsRoutines (same order as createRoutine) to avoid deadlocks.
        if (patch.enabled === true) {
          await lockUserForQuotaTx(tx, userId);
        }
        const existingRows = await tx
          .select()
          .from(botsRoutines)
          .where(
            and(
              eq(botsRoutines.id, routineId),
              eq(botsRoutines.userId, userId),
              isNull(botsRoutines.deletedAt),
            ),
          )
          .for('update')
          .limit(1);
        const existing = existingRows[0];
        if (!existing) {
          return null;
        }
        if (patch.enabled === true && !existing.enabled) {
          await assertActiveRoutineQuotaTx(tx, userId, {
            userAlreadyLocked: true,
          });
        }

        const nextValues: Partial<typeof botsRoutines.$inferInsert> = {
          ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
          ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
          ...(patch.target !== undefined
            ? {
                targetType: patch.target.type,
                targetId: patch.target.id,
                mentionBotIdsJson: serializeMentionBotIds(
                  patch.target.mentionBotIds,
                ),
              }
            : {}),
          ...(patch.modelTier !== undefined
            ? { modelTier: patch.modelTier }
            : {}),
          ...(patch.maxSteps !== undefined
            ? { maxStepsPerRun: normalizeMaxStepsInput(patch.maxSteps) }
            : {}),
          ...(patch.maxSpendUsd !== undefined
            ? { maxSpendCents: optionalUsdToSpendCents(patch.maxSpendUsd) }
            : {}),
          ...(patch.trigger !== undefined
            ? triggerToColumns(patch.trigger)
            : {}),
          ...(patch.webhookTokenHash !== undefined
            ? { webhookTokenHash: patch.webhookTokenHash }
            : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.nextRunAt !== undefined
            ? { nextRunAt: patch.nextRunAt }
            : {}),
          ...(patch.consecutiveFailures !== undefined
            ? { consecutiveFailures: patch.consecutiveFailures }
            : {}),
          ...(patch.lastError !== undefined
            ? { lastError: patch.lastError }
            : {}),
          updatedAt: now,
        };
        await tx
          .update(botsRoutines)
          .set(nextValues)
          .where(eq(botsRoutines.id, routineId));
        const refreshed = await tx
          .select()
          .from(botsRoutines)
          .where(eq(botsRoutines.id, routineId))
          .limit(1);
        return refreshed[0] ? mapRow(refreshed[0]) : null;
      },
      { isolationLevel: 'read committed' },
    );
  }

  async rotateRoutineWebhookToken(
    routineId: string,
    userId: string,
    input: RotateRoutineWebhookTokenInput,
  ): Promise<RoutineRecord | null> {
    const now = input.now ?? new Date();
    const [result] = await this.db
      .update(botsRoutines)
      .set({
        webhookTokenHash: input.tokenHash,
        webhookTokenPrefix: input.tokenPrefix,
        updatedAt: now,
      })
      .where(
        and(
          eq(botsRoutines.id, routineId),
          eq(botsRoutines.userId, userId),
          eq(botsRoutines.triggerKind, 'webhook'),
          isNull(botsRoutines.deletedAt),
        ),
      );
    if (result.affectedRows !== 1) {
      return null;
    }
    return this.findRoutineByIdForUser(routineId, userId);
  }

  async deleteRoutine(
    routineId: string,
    userId: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    const [result] = await this.db
      .update(botsRoutines)
      .set({
        enabled: false,
        nextRunAt: null,
        deletedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(botsRoutines.id, routineId),
          eq(botsRoutines.userId, userId),
          isNull(botsRoutines.deletedAt),
        ),
      );
    return result.affectedRows === 1;
  }

  async cascadeDeleteRoutinesByTarget(
    targetType: RoutineTargetType,
    targetId: string,
    userId: string,
    now: Date = new Date(),
  ): Promise<number> {
    return cascadeDeleteRoutinesByTargetTx(
      this.db,
      targetType,
      targetId,
      userId,
      now,
    );
  }

  async listDueScheduledRoutines(
    now: Date,
    limit = 50,
  ): Promise<RoutineRecord[]> {
    const rows = await this.db
      .select()
      .from(botsRoutines)
      .where(
        and(
          eq(botsRoutines.enabled, true),
          eq(botsRoutines.triggerKind, 'schedule'),
          isNull(botsRoutines.deletedAt),
          isNotNull(botsRoutines.nextRunAt),
          lte(botsRoutines.nextRunAt, now),
        ),
      )
      .orderBy(asc(botsRoutines.nextRunAt))
      .limit(limit);
    return rows.map(mapRow);
  }

  async claimScheduledRoutine(
    input: ClaimScheduledRoutineInput,
  ): Promise<RoutineRecord | null> {
    const [updateResult] = await this.db
      .update(botsRoutines)
      .set({
        nextRunAt: input.nextRunAt,
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.lastRunStatus !== undefined
          ? { lastRunStatus: input.lastRunStatus }
          : {}),
        ...(input.lastRunAt !== undefined
          ? { lastRunAt: input.lastRunAt }
          : {}),
        ...(input.lastError !== undefined
          ? { lastError: input.lastError }
          : {}),
        updatedAt: input.now,
      })
      .where(
        and(
          eq(botsRoutines.id, input.routineId),
          eq(botsRoutines.enabled, true),
          eq(botsRoutines.triggerKind, 'schedule'),
          isNull(botsRoutines.deletedAt),
          eq(botsRoutines.nextRunAt, input.expectedNextRunAt),
          lte(botsRoutines.nextRunAt, input.now),
        ),
      );

    if (updateResult.affectedRows !== 1) {
      return null;
    }
    return this.findRoutineById(input.routineId);
  }

  async recordRoutineRunOutcome(
    routineId: string,
    input: RecordRoutineOutcomeInput,
  ): Promise<RoutineRecord | null> {
    const now = input.now ?? new Date();
    const [updateResult] = await this.db
      .update(botsRoutines)
      .set({
        lastRunStatus: input.lastRunStatus,
        lastRunAt: input.lastRunAt,
        lastError: input.lastError,
        ...(input.consecutiveFailures !== undefined
          ? { consecutiveFailures: input.consecutiveFailures }
          : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.nextRunAt !== undefined
          ? { nextRunAt: input.nextRunAt }
          : {}),
        updatedAt: now,
      })
      .where(and(eq(botsRoutines.id, routineId), isNull(botsRoutines.deletedAt)));
    if (updateResult.affectedRows !== 1) {
      return null;
    }
    return this.findRoutineById(routineId);
  }

  tryConsumeAutomaticRunQuota(
    input: ConsumeAutomaticRunQuotaInput,
  ): Promise<ConsumeAutomaticRunQuotaResult> {
    return tryConsumeAutomaticRunQuotaMysql(this.db, input);
  }

  recordRoutineRun(input: RecordRoutineRunInput): Promise<ActivityItem> {
    return recordRoutineRunMysql(this.db, input);
  }

  finishRoutineRun(
    routineRunId: string,
    input: FinishRoutineRunInput,
  ): Promise<ActivityItem | null> {
    return finishRoutineRunMysql(this.db, routineRunId, input);
  }

  listRecentRoutineRunsByUser(
    userId: string,
    limit?: number,
    status?: ActivityItemStatus,
  ): Promise<ActivityItem[]> {
    return listRecentRoutineRunsByUserMysql(this.db, userId, limit, status);
  }

  listRoutineRunsByUserInWindow(
    userId: string,
    start: Date,
    end: Date,
    limit?: number,
  ): Promise<ActivityItem[]> {
    return listRoutineRunsByUserInWindowMysql(this.db, userId, start, end, limit);
  }
}

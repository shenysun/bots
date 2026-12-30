import { randomUUID } from 'node:crypto';
import type {
  ActivityItem,
  ActivityItemStatus,
  ActivityTriggerKind,
  RoutineTarget,
  RoutineTargetType,
  RoutineTrigger,
} from '@bots/protocol';
import {
  normalizeMaxSpendUsdInput,
  normalizeMaxStepsInput,
} from './mappers.js';
import {
  ActiveRoutineLimitExceededError,
  MAX_ACTIVE_ROUTINES_PER_USER,
  MAX_ROUTINE_RUN_HISTORY_PER_USER,
  ROUTINE_RUN_HISTORY_RETENTION_MS,
  truncateRoutineRunText,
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

function cloneTarget(target: RoutineTarget): RoutineTarget {
  return {
    type: target.type,
    id: target.id,
    ...(target.mentionBotIds && target.mentionBotIds.length > 0
      ? { mentionBotIds: [...target.mentionBotIds] }
      : {}),
  };
}

function cloneTrigger(trigger: RoutineTrigger): RoutineTrigger {
  return { ...trigger };
}

function cloneRecord(record: RoutineRecord): RoutineRecord {
  return {
    ...record,
    target: cloneTarget(record.target),
    trigger: cloneTrigger(record.trigger),
  };
}

interface StoredRoutineRun {
  readonly id: string;
  readonly routineId: string;
  readonly userId: string;
  readonly triggerKind: ActivityTriggerKind;
  readonly countedTowardQuota: boolean;
  readonly status: ActivityItemStatus;
  readonly chatRunId: string | null;
  readonly targetType: RoutineTargetType | null;
  readonly targetId: string | null;
  readonly summary: string | null;
  readonly errorMessage: string | null;
  readonly triggeredAtMs: number;
  readonly finishedAtMs: number | null;
  readonly durationMs: number | null;
}

export class InMemoryRoutineStore implements RoutineStore {
  private readonly recordsById = new Map<string, RoutineRecord>();
  private readonly runsByUser = new Map<string, StoredRoutineRun[]>();
  private readonly userIdByRunId = new Map<string, string>();

  listRoutinesByUserIdSync(userId: string): RoutineRecord[] {
    return [...this.recordsById.values()]
      .filter((r) => r.userId === userId && r.deletedAt === null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(cloneRecord);
  }

  async listRoutinesByUserId(userId: string): Promise<RoutineRecord[]> {
    return this.listRoutinesByUserIdSync(userId);
  }

  async findRoutineById(routineId: string): Promise<RoutineRecord | null> {
    const record = this.recordsById.get(routineId);
    if (!record || record.deletedAt !== null) {
      return null;
    }
    return cloneRecord(record);
  }

  async findRoutineByIdForUser(
    routineId: string,
    userId: string,
  ): Promise<RoutineRecord | null> {
    const record = this.recordsById.get(routineId);
    if (!record || record.userId !== userId || record.deletedAt !== null) {
      return null;
    }
    return cloneRecord(record);
  }

  countActiveRoutinesByUserIdSync(userId: string): number {
    let count = 0;
    for (const record of this.recordsById.values()) {
      if (
        record.userId === userId &&
        record.deletedAt === null &&
        record.enabled
      ) {
        count += 1;
      }
    }
    return count;
  }

  async countActiveRoutinesByUserId(userId: string): Promise<number> {
    return this.countActiveRoutinesByUserIdSync(userId);
  }

  createRoutineSync(input: CreateRoutineInput): RoutineRecord {
    const enabled = input.enabled ?? true;
    if (enabled) {
      const activeCount = this.countActiveRoutinesByUserIdSync(input.userId);
      if (activeCount >= MAX_ACTIVE_ROUTINES_PER_USER) {
        throw new ActiveRoutineLimitExceededError();
      }
    }
    const nowIso = (input.now ?? new Date()).toISOString();
    const record: RoutineRecord = {
      id: input.id ?? randomUUID(),
      userId: input.userId,
      name: input.name.trim(),
      prompt: input.prompt,
      target: cloneTarget(input.target),
      modelTier: input.modelTier ?? null,
      maxSteps: normalizeMaxStepsInput(input.maxSteps),
      maxSpendUsd: normalizeMaxSpendUsdInput(input.maxSpendUsd),
      trigger: cloneTrigger(input.trigger),
      webhookTokenHash: input.webhookTokenHash ?? null,
      enabled,
      nextRunAt: input.nextRunAt ? input.nextRunAt.toISOString() : null,
      lastRunAt: null,
      lastRunStatus: null,
      lastError: null,
      consecutiveFailures: 0,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.recordsById.set(record.id, record);
    return cloneRecord(record);
  }

  async createRoutine(input: CreateRoutineInput): Promise<RoutineRecord> {
    return this.createRoutineSync(input);
  }

  updateRoutineSync(
    routineId: string,
    userId: string,
    patch: UpdateRoutinePatch,
  ): RoutineRecord | null {
    const existing = this.recordsById.get(routineId);
    if (
      !existing ||
      existing.userId !== userId ||
      existing.deletedAt !== null
    ) {
      return null;
    }
    if (patch.enabled === true && !existing.enabled) {
      const activeCount = this.countActiveRoutinesByUserIdSync(userId);
      if (activeCount >= MAX_ACTIVE_ROUTINES_PER_USER) {
        throw new ActiveRoutineLimitExceededError();
      }
    }
    const updated: RoutineRecord = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
      ...(patch.target !== undefined ? { target: cloneTarget(patch.target) } : {}),
      ...(patch.modelTier !== undefined ? { modelTier: patch.modelTier } : {}),
      ...(patch.maxSteps !== undefined
        ? { maxSteps: normalizeMaxStepsInput(patch.maxSteps) }
        : {}),
      ...(patch.maxSpendUsd !== undefined
        ? { maxSpendUsd: normalizeMaxSpendUsdInput(patch.maxSpendUsd) }
        : {}),
      ...(patch.trigger !== undefined
        ? { trigger: cloneTrigger(patch.trigger) }
        : {}),
      ...(patch.webhookTokenHash !== undefined
        ? { webhookTokenHash: patch.webhookTokenHash }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.nextRunAt !== undefined
        ? { nextRunAt: patch.nextRunAt ? patch.nextRunAt.toISOString() : null }
        : {}),
      ...(patch.consecutiveFailures !== undefined
        ? { consecutiveFailures: patch.consecutiveFailures }
        : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      updatedAt: (patch.now ?? new Date()).toISOString(),
    };
    this.recordsById.set(routineId, updated);
    return cloneRecord(updated);
  }

  async updateRoutine(
    routineId: string,
    userId: string,
    patch: UpdateRoutinePatch,
  ): Promise<RoutineRecord | null> {
    return this.updateRoutineSync(routineId, userId, patch);
  }

  async rotateRoutineWebhookToken(
    routineId: string,
    userId: string,
    input: RotateRoutineWebhookTokenInput,
  ): Promise<RoutineRecord | null> {
    const existing = this.recordsById.get(routineId);
    if (
      !existing ||
      existing.userId !== userId ||
      existing.deletedAt !== null ||
      existing.trigger.kind !== 'webhook'
    ) {
      return null;
    }
    const updated: RoutineRecord = {
      ...existing,
      trigger: {
        kind: 'webhook',
        tokenPrefix: input.tokenPrefix,
      },
      webhookTokenHash: input.tokenHash,
      updatedAt: (input.now ?? new Date()).toISOString(),
    };
    this.recordsById.set(routineId, updated);
    return cloneRecord(updated);
  }

  async deleteRoutine(
    routineId: string,
    userId: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    const existing = this.recordsById.get(routineId);
    if (
      !existing ||
      existing.userId !== userId ||
      existing.deletedAt !== null
    ) {
      return false;
    }
    const nowIso = now.toISOString();
    this.recordsById.set(routineId, {
      ...existing,
      enabled: false,
      nextRunAt: null,
      deletedAt: nowIso,
      updatedAt: nowIso,
    });
    return true;
  }

  async cascadeDeleteRoutinesByTarget(
    targetType: RoutineTargetType,
    targetId: string,
    userId: string,
    now: Date = new Date(),
  ): Promise<number> {
    const nowIso = now.toISOString();
    let affected = 0;
    for (const [id, record] of this.recordsById.entries()) {
      if (
        record.userId === userId &&
        record.deletedAt === null &&
        record.target.type === targetType &&
        record.target.id === targetId
      ) {
        this.recordsById.set(id, {
          ...record,
          enabled: false,
          nextRunAt: null,
          deletedAt: nowIso,
          updatedAt: nowIso,
        });
        affected += 1;
      }
    }
    return affected;
  }

  async listDueScheduledRoutines(
    now: Date,
    limit = 50,
  ): Promise<RoutineRecord[]> {
    const nowMs = now.getTime();
    return [...this.recordsById.values()]
      .filter(
        (r) =>
          r.deletedAt === null &&
          r.enabled &&
          r.trigger.kind === 'schedule' &&
          r.nextRunAt !== null &&
          new Date(r.nextRunAt).getTime() <= nowMs,
      )
      .sort(
        (a, b) =>
          new Date(a.nextRunAt!).getTime() - new Date(b.nextRunAt!).getTime(),
      )
      .slice(0, limit)
      .map(cloneRecord);
  }

  async claimScheduledRoutine(
    input: ClaimScheduledRoutineInput,
  ): Promise<RoutineRecord | null> {
    const existing = this.recordsById.get(input.routineId);
    if (
      !existing ||
      existing.deletedAt !== null ||
      !existing.enabled ||
      existing.trigger.kind !== 'schedule' ||
      existing.nextRunAt === null
    ) {
      return null;
    }
    const existingMs = new Date(existing.nextRunAt).getTime();
    if (
      existingMs !== input.expectedNextRunAt.getTime() ||
      existingMs > input.now.getTime()
    ) {
      return null;
    }
    const updated: RoutineRecord = {
      ...existing,
      nextRunAt: input.nextRunAt ? input.nextRunAt.toISOString() : null,
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.lastRunStatus !== undefined
        ? { lastRunStatus: input.lastRunStatus }
        : {}),
      ...(input.lastRunAt !== undefined
        ? { lastRunAt: input.lastRunAt.toISOString() }
        : {}),
      ...(input.lastError !== undefined ? { lastError: input.lastError } : {}),
      updatedAt: input.now.toISOString(),
    };
    this.recordsById.set(existing.id, updated);
    return cloneRecord(updated);
  }

  async recordRoutineRunOutcome(
    routineId: string,
    input: RecordRoutineOutcomeInput,
  ): Promise<RoutineRecord | null> {
    const existing = this.recordsById.get(routineId);
    if (!existing || existing.deletedAt !== null) {
      return null;
    }
    const updated: RoutineRecord = {
      ...existing,
      lastRunStatus: input.lastRunStatus,
      lastRunAt: input.lastRunAt.toISOString(),
      lastError: input.lastError,
      ...(input.consecutiveFailures !== undefined
        ? { consecutiveFailures: input.consecutiveFailures }
        : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.nextRunAt !== undefined
        ? { nextRunAt: input.nextRunAt ? input.nextRunAt.toISOString() : null }
        : {}),
      updatedAt: (input.now ?? new Date()).toISOString(),
    };
    this.recordsById.set(routineId, updated);
    return cloneRecord(updated);
  }

  async tryConsumeAutomaticRunQuota(
    input: ConsumeAutomaticRunQuotaInput,
  ): Promise<ConsumeAutomaticRunQuotaResult> {
    const cutoffMs = input.now.getTime() - input.windowMs;
    const existing = this.runsByUser.get(input.userId) ?? [];
    const countedInWindow = existing.filter(
      (item) => item.countedTowardQuota && item.triggeredAtMs >= cutoffMs,
    );
    if (countedInWindow.length >= input.maxRuns) {
      return { allowed: false };
    }
    const id = randomUUID();
    const row: StoredRoutineRun = {
      id,
      routineId: input.routineId,
      userId: input.userId,
      triggerKind: input.triggerKind,
      countedTowardQuota: true,
      status: 'running',
      chatRunId: null,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      summary: null,
      errorMessage: null,
      triggeredAtMs: input.now.getTime(),
      finishedAtMs: null,
      durationMs: null,
    };
    this.appendAndPruneRun(input.userId, row, input.now.getTime());
    return { allowed: true, routineRunId: id };
  }

  async recordRoutineRun(input: RecordRoutineRunInput): Promise<ActivityItem> {
    const id = input.id ?? randomUUID();
    const triggeredAtMs = input.triggeredAt.getTime();
    const finishedAtMs = input.finishedAt ? input.finishedAt.getTime() : null;
    const durationMs =
      input.durationMs !== undefined
        ? input.durationMs
        : finishedAtMs !== null
          ? Math.max(0, finishedAtMs - triggeredAtMs)
          : null;
    const row: StoredRoutineRun = {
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
      triggeredAtMs,
      finishedAtMs,
      durationMs,
    };
    this.appendAndPruneRun(input.userId, row, triggeredAtMs);
    return this.toActivityItem(row);
  }

  async finishRoutineRun(
    routineRunId: string,
    input: FinishRoutineRunInput,
  ): Promise<ActivityItem | null> {
    const userId = this.userIdByRunId.get(routineRunId);
    if (!userId) {
      return null;
    }
    const existingList = this.runsByUser.get(userId);
    if (!existingList) {
      return null;
    }
    const idx = existingList.findIndex((item) => item.id === routineRunId);
    if (idx === -1) {
      return null;
    }
    const current = existingList[idx]!;
    const finishedAtMs = input.finishedAt.getTime();
    const durationMs =
      input.durationMs !== undefined
        ? input.durationMs
        : Math.max(0, finishedAtMs - current.triggeredAtMs);
    const updated: StoredRoutineRun = {
      ...current,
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
      finishedAtMs,
      durationMs,
    };
    existingList[idx] = updated;
    return this.toActivityItem(updated);
  }

  async listRecentRoutineRunsByUser(
    userId: string,
    limit = 50,
    status?: ActivityItemStatus,
  ): Promise<ActivityItem[]> {
    const boundedLimit = Math.max(
      1,
      Math.min(limit, MAX_ROUTINE_RUN_HISTORY_PER_USER),
    );
    const retentionCutoffMs = Date.now() - ROUTINE_RUN_HISTORY_RETENTION_MS;
    const runs = this.runsByUser.get(userId) ?? [];
    return runs
      .filter(
        (item) =>
          item.triggeredAtMs >= retentionCutoffMs &&
          (status ? item.status === status : true),
      )
      .sort(
        (a, b) =>
          b.triggeredAtMs - a.triggeredAtMs || b.id.localeCompare(a.id),
      )
      .slice(0, boundedLimit)
      .map((item) => this.toActivityItem(item));
  }

  async listRoutineRunsByUserInWindow(
    userId: string,
    start: Date,
    end: Date,
    limit = MAX_ROUTINE_RUN_HISTORY_PER_USER,
  ): Promise<ActivityItem[]> {
    const startMs = start.getTime();
    const endMs = end.getTime();
    if (startMs > endMs) {
      return [];
    }
    const boundedLimit = Math.max(
      1,
      Math.min(limit, MAX_ROUTINE_RUN_HISTORY_PER_USER),
    );
    const runs = this.runsByUser.get(userId) ?? [];
    return runs
      .filter(
        (item) => item.triggeredAtMs >= startMs && item.triggeredAtMs <= endMs,
      )
      .sort(
        (a, b) =>
          b.triggeredAtMs - a.triggeredAtMs || b.id.localeCompare(a.id),
      )
      .slice(0, boundedLimit)
      .map((item) => this.toActivityItem(item));
  }

  private appendAndPruneRun(
    userId: string,
    row: StoredRoutineRun,
    nowMs: number,
  ): void {
    const retentionCutoffMs = nowMs - ROUTINE_RUN_HISTORY_RETENTION_MS;
    const next = [...(this.runsByUser.get(userId) ?? []), row]
      .filter((item) => item.triggeredAtMs >= retentionCutoffMs)
      .sort(
        (a, b) =>
          b.triggeredAtMs - a.triggeredAtMs || b.id.localeCompare(a.id),
      );
    const kept = next.slice(0, MAX_ROUTINE_RUN_HISTORY_PER_USER);
    for (const removed of next.slice(MAX_ROUTINE_RUN_HISTORY_PER_USER)) {
      this.userIdByRunId.delete(removed.id);
    }
    for (const existing of this.runsByUser.get(userId) ?? []) {
      if (existing.triggeredAtMs < retentionCutoffMs) {
        this.userIdByRunId.delete(existing.id);
      }
    }
    this.runsByUser.set(userId, kept);
    if (kept.some((item) => item.id === row.id)) {
      this.userIdByRunId.set(row.id, userId);
    }
  }

  private toActivityItem(row: StoredRoutineRun): ActivityItem {
    return {
      id: row.id,
      routineId: row.routineId,
      routineName: this.recordsById.get(row.routineId)?.name ?? 'Routine',
      triggerKind: row.triggerKind,
      status: row.status,
      chatRunId: row.chatRunId,
      targetType: row.targetType,
      targetId: row.targetId,
      summary: row.summary,
      errorMessage: row.errorMessage,
      triggeredAt: new Date(row.triggeredAtMs).toISOString(),
      finishedAt:
        row.finishedAtMs !== null
          ? new Date(row.finishedAtMs).toISOString()
          : null,
      durationMs: row.durationMs,
    };
  }
}

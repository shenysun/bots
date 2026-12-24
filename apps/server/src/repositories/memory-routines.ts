import { randomUUID } from 'node:crypto';
import type { RoutineTarget, RoutineTargetType, RoutineTrigger } from '@bots/protocol';
import {
  ActiveRoutineLimitExceededError,
  MAX_ACTIVE_ROUTINES_PER_USER,
  type ClaimScheduledRoutineInput,
  type ConsumeAutomaticRunQuotaInput,
  type CreateRoutineInput,
  type RecordRoutineOutcomeInput,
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

interface StoredAutoRun {
  readonly id: string;
  readonly routineId: string;
  readonly userId: string;
  readonly triggerKind: 'schedule' | 'webhook';
  readonly triggeredAtMs: number;
}

export class InMemoryRoutineStore implements RoutineStore {
  private readonly recordsById = new Map<string, RoutineRecord>();
  private readonly autoRunsByUser = new Map<string, StoredAutoRun[]>();

  async listRoutinesByUserId(userId: string): Promise<RoutineRecord[]> {
    return [...this.recordsById.values()]
      .filter((r) => r.userId === userId && r.deletedAt === null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(cloneRecord);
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

  async countActiveRoutinesByUserId(userId: string): Promise<number> {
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

  async createRoutine(input: CreateRoutineInput): Promise<RoutineRecord> {
    const enabled = input.enabled ?? true;
    if (enabled) {
      const activeCount = await this.countActiveRoutinesByUserId(input.userId);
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

  async updateRoutine(
    routineId: string,
    userId: string,
    patch: UpdateRoutinePatch,
  ): Promise<RoutineRecord | null> {
    const existing = this.recordsById.get(routineId);
    if (
      !existing ||
      existing.userId !== userId ||
      existing.deletedAt !== null
    ) {
      return null;
    }
    if (patch.enabled === true && !existing.enabled) {
      const activeCount = await this.countActiveRoutinesByUserId(userId);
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
  ): Promise<boolean> {
    const cutoffMs = input.now.getTime() - input.windowMs;
    const existing = this.autoRunsByUser.get(input.userId) ?? [];
    const active = existing.filter((item) => item.triggeredAtMs >= cutoffMs);
    if (active.length >= input.maxRuns) {
      this.autoRunsByUser.set(input.userId, active);
      return false;
    }
    this.autoRunsByUser.set(input.userId, [
      ...active,
      {
        id: randomUUID(),
        routineId: input.routineId,
        userId: input.userId,
        triggerKind: input.triggerKind,
        triggeredAtMs: input.now.getTime(),
      },
    ]);
    return true;
  }
}

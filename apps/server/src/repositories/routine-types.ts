import type {
  ActivityItem,
  ActivityItemStatus,
  ActivityTriggerKind,
  ModelTier,
  RoutineDto,
  RoutineLastRunStatus,
  RoutineTarget,
  RoutineTargetType,
  RoutineTrigger,
  RoutineTriggerKind,
} from '@bots/protocol';

export const MAX_ACTIVE_ROUTINES_PER_USER = 30;
export const MAX_AUTO_RUNS_PER_HOUR_PER_USER = 60;
export const AUTO_RUN_QUOTA_WINDOW_MS = 60 * 60 * 1000;
export const AUTO_PAUSE_FAILURE_THRESHOLD = 5;
export const MAX_ROUTINE_RUN_HISTORY_PER_USER = 200;
export const ROUTINE_RUN_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const ROUTINE_RUN_TEXT_MAX_LENGTH = 500;

export function truncateRoutineRunText(
  value: string | null | undefined,
): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.slice(0, ROUTINE_RUN_TEXT_MAX_LENGTH);
}

export class ActiveRoutineLimitExceededError extends Error {
  constructor(limit = MAX_ACTIVE_ROUTINES_PER_USER) {
    super(`Maximum of ${limit} active routines per user exceeded`);
    this.name = 'ActiveRoutineLimitExceededError';
  }
}

export interface RoutineRecord {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly prompt: string;
  readonly target: RoutineTarget;
  readonly modelTier: ModelTier | null;
  readonly maxSteps: number | null;
  readonly maxSpendUsd: number | null;
  readonly trigger: RoutineTrigger;
  readonly webhookTokenHash: string | null;
  readonly enabled: boolean;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastRunStatus: RoutineLastRunStatus | null;
  readonly lastError: string | null;
  readonly consecutiveFailures: number;
  readonly deletedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateRoutineInput {
  readonly id?: string;
  readonly userId: string;
  readonly name: string;
  readonly prompt: string;
  readonly target: RoutineTarget;
  readonly modelTier?: ModelTier | null;
  readonly maxSteps?: number | null;
  readonly maxSpendUsd?: number | null;
  readonly trigger: RoutineTrigger;
  readonly webhookTokenHash?: string | null;
  readonly enabled?: boolean;
  readonly nextRunAt: Date | null;
  readonly now?: Date;
}

export interface UpdateRoutinePatch {
  readonly name?: string;
  readonly prompt?: string;
  readonly target?: RoutineTarget;
  readonly modelTier?: ModelTier | null;
  readonly maxSteps?: number | null;
  readonly maxSpendUsd?: number | null;
  readonly trigger?: RoutineTrigger;
  readonly webhookTokenHash?: string | null;
  readonly enabled?: boolean;
  readonly nextRunAt?: Date | null;
  readonly consecutiveFailures?: number;
  readonly lastError?: string | null;
  readonly now?: Date;
}

export interface RotateRoutineWebhookTokenInput {
  readonly tokenHash: string;
  readonly tokenPrefix: string;
  readonly now?: Date;
}

export interface ClaimScheduledRoutineInput {
  readonly routineId: string;
  readonly expectedNextRunAt: Date;
  readonly nextRunAt: Date | null;
  readonly enabled?: boolean;
  readonly lastRunStatus?: RoutineLastRunStatus;
  readonly lastRunAt?: Date;
  readonly lastError?: string | null;
  readonly now: Date;
}

export interface RecordRoutineOutcomeInput {
  readonly lastRunStatus: RoutineLastRunStatus;
  readonly lastRunAt: Date;
  readonly lastError: string | null;
  readonly consecutiveFailures?: number;
  readonly enabled?: boolean;
  readonly nextRunAt?: Date | null;
  readonly now?: Date;
}

export interface ConsumeAutomaticRunQuotaInput {
  readonly userId: string;
  readonly routineId: string;
  readonly triggerKind: RoutineTriggerKind;
  readonly targetType?: RoutineTargetType | null;
  readonly targetId?: string | null;
  readonly now: Date;
  readonly windowMs: number;
  readonly maxRuns: number;
}

export interface ConsumeAutomaticRunQuotaResult {
  readonly allowed: boolean;
  readonly routineRunId?: string;
}

export interface RecordRoutineRunInput {
  readonly id?: string;
  readonly userId: string;
  readonly routineId: string;
  readonly triggerKind: ActivityTriggerKind;
  readonly countedTowardQuota: boolean;
  readonly status: ActivityItemStatus;
  readonly chatRunId?: string | null;
  readonly targetType?: RoutineTargetType | null;
  readonly targetId?: string | null;
  readonly summary?: string | null;
  readonly errorMessage?: string | null;
  readonly triggeredAt: Date;
  readonly finishedAt?: Date | null;
  readonly durationMs?: number | null;
}

export interface FinishRoutineRunInput {
  readonly status: ActivityItemStatus;
  readonly chatRunId?: string | null;
  readonly targetType?: RoutineTargetType | null;
  readonly targetId?: string | null;
  readonly summary?: string | null;
  readonly errorMessage?: string | null;
  readonly finishedAt: Date;
  readonly durationMs?: number | null;
}

export function toRoutineDto(
  record: RoutineRecord,
  buildWebhookUrlForId?: (routineId: string) => string,
): RoutineDto {
  const trigger: RoutineTrigger =
    record.trigger.kind === 'webhook' && buildWebhookUrlForId
      ? {
          kind: 'webhook',
          tokenPrefix: record.trigger.tokenPrefix,
          webhookUrl: buildWebhookUrlForId(record.id),
        }
      : { ...record.trigger };
  return {
    id: record.id,
    userId: record.userId,
    name: record.name,
    prompt: record.prompt,
    target: {
      type: record.target.type,
      id: record.target.id,
      ...(record.target.mentionBotIds && record.target.mentionBotIds.length > 0
        ? { mentionBotIds: [...record.target.mentionBotIds] }
        : {}),
    },
    modelTier: record.modelTier,
    maxSteps: record.maxSteps,
    maxSpendUsd: record.maxSpendUsd,
    trigger,
    enabled: record.enabled,
    nextRunAt: record.nextRunAt,
    lastRunAt: record.lastRunAt,
    lastRunStatus: record.lastRunStatus,
    lastError: record.lastError,
    consecutiveFailures: record.consecutiveFailures,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export interface RoutineStore {
  listRoutinesByUserId(userId: string): Promise<RoutineRecord[]>;
  findRoutineById(routineId: string): Promise<RoutineRecord | null>;
  findRoutineByIdForUser(
    routineId: string,
    userId: string,
  ): Promise<RoutineRecord | null>;
  countActiveRoutinesByUserId(userId: string): Promise<number>;
  createRoutine(input: CreateRoutineInput): Promise<RoutineRecord>;
  updateRoutine(
    routineId: string,
    userId: string,
    patch: UpdateRoutinePatch,
  ): Promise<RoutineRecord | null>;
  rotateRoutineWebhookToken(
    routineId: string,
    userId: string,
    input: RotateRoutineWebhookTokenInput,
  ): Promise<RoutineRecord | null>;
  deleteRoutine(
    routineId: string,
    userId: string,
    now?: Date,
  ): Promise<boolean>;
  cascadeDeleteRoutinesByTarget(
    targetType: RoutineTargetType,
    targetId: string,
    userId: string,
    now?: Date,
  ): Promise<number>;
  listDueScheduledRoutines(now: Date, limit?: number): Promise<RoutineRecord[]>;
  claimScheduledRoutine(
    input: ClaimScheduledRoutineInput,
  ): Promise<RoutineRecord | null>;
  recordRoutineRunOutcome(
    routineId: string,
    input: RecordRoutineOutcomeInput,
  ): Promise<RoutineRecord | null>;
  tryConsumeAutomaticRunQuota(
    input: ConsumeAutomaticRunQuotaInput,
  ): Promise<ConsumeAutomaticRunQuotaResult>;
  recordRoutineRun(input: RecordRoutineRunInput): Promise<ActivityItem>;
  finishRoutineRun(
    routineRunId: string,
    input: FinishRoutineRunInput,
  ): Promise<ActivityItem | null>;
  listRecentRoutineRunsByUser(
    userId: string,
    limit?: number,
    status?: ActivityItemStatus,
  ): Promise<ActivityItem[]>;
  listRoutineRunsByUserInWindow(
    userId: string,
    start: Date,
    end: Date,
    limit?: number,
  ): Promise<ActivityItem[]>;
}

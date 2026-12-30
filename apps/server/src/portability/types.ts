import type {
  BotDto,
  ExecutionSecretDto,
  ExportPreviewResult,
  GroupDto,
  ImportBotPlanItem,
  ImportGroupPlanItem,
  ImportMode,
  ImportPreviewResult,
  ImportRoutinePlanItem,
  ImportSkillPlanItem,
  McpConnectorDto,
  ModelTier,
  PortableBot,
  PortableBundleV1,
  PortableGroup,
  PortableRoutine,
  PortableSkill,
  RoutineScheduleTrigger,
  SkillDto,
} from '@bots/protocol';
import type { RoutineRecord } from '../repositories/routine-types.js';

export interface PortabilityWorkspaceSnapshot {
  readonly bots: readonly BotDto[];
  readonly skills: readonly SkillDto[];
  readonly groups: readonly GroupDto[];
  readonly routines: readonly RoutineRecord[];
  readonly connectors: readonly McpConnectorDto[];
  readonly secrets: readonly ExecutionSecretDto[];
}

export interface BuildPortableBundleResult {
  readonly bundle: PortableBundleV1;
  readonly yamlText: string;
  readonly preview: ExportPreviewResult;
}

export interface PlannedSkillOp {
  readonly planItem: ImportSkillPlanItem;
  readonly source: PortableSkill;
  readonly modifiedInPlace: boolean;
}

export interface PlannedBotOp {
  readonly planItem: ImportBotPlanItem;
  readonly source: PortableBot;
  readonly desiredSkillSlugs: readonly string[];
  readonly modelTier: ModelTier | null;
  readonly maxSteps: number | null;
  readonly maxSpendUsd: number | null;
}

export interface PlannedGroupOp {
  readonly planItem: ImportGroupPlanItem;
  readonly source: PortableGroup;
  readonly memberBotKeys: readonly string[];
}

export type PlannedRoutineTrigger =
  | {
      readonly kind: 'schedule';
      readonly trigger: RoutineScheduleTrigger;
      readonly nextRunAt: Date | null;
    }
  | {
      readonly kind: 'webhook';
      readonly webhookTokenStrategy: 'generate_fresh' | 'preserve_existing';
      readonly preservedTokenPrefix?: string;
      readonly preservedTokenHash?: string | null;
    };

export interface PlannedRoutineOp {
  readonly planItem: ImportRoutinePlanItem;
  readonly source: PortableRoutine;
  readonly targetBundleKey: string;
  readonly mentionBotKeys: readonly string[];
  readonly triggerPlan: PlannedRoutineTrigger;
  readonly enabled: boolean;
  readonly modelTier: ModelTier | null;
  readonly maxSteps: number | null;
  readonly maxSpendUsd: number | null;
}

export interface ImportPlan {
  readonly mode: ImportMode;
  readonly preview: ImportPreviewResult;
  readonly skillOps: readonly PlannedSkillOp[];
  readonly botOps: readonly PlannedBotOp[];
  readonly groupOps: readonly PlannedGroupOp[];
  readonly routineOps: readonly PlannedRoutineOp[];
  readonly affectedBotIdsForLeaseRelease: readonly string[];
}

import type {
  BotDto,
  ExecutionSecretDto,
  GroupDto,
  ImportBotPlanItem,
  ImportGroupPlanItem,
  ImportRoutinePlanItem,
  ImportSkillPlanItem,
  McpConnectorDto,
  PortabilityScope,
  SkillDto,
} from '@bots/protocol';
import { assertPortableBundleSafe } from '../portability/bundle-safety.js';
import { buildImportPlan } from '../portability/import-planner.js';
import type { PortabilityWorkspaceSnapshot } from '../portability/types.js';
import type { BotUpdatePatch, CreateDerivedBotInput } from './bot-defaults.js';
import {
  assembleApplyWorkspaceBundleResult,
  assertImportPlanApplicable,
  PortabilityArchivedBotError,
  PortabilitySourceBotNotFoundError,
  resolveRoutineTargetForWrite,
  resolveRoutineTriggerForWrite,
  type ApplyWorkspaceBundleInput,
  type ApplyWorkspaceBundleResult,
} from './portability-types.js';
import type {
  CreateRoutineInput,
  RoutineRecord,
  UpdateRoutinePatch,
} from './routine-types.js';
import type { CreateSkillInput, UpdateSkillPatch } from './skill-types.js';
import type { CreateGroupInput, GroupUpdatePatch } from './types.js';

export interface InMemoryPortabilityDeps {
  listBotsByUserId(userId: string): BotDto[];
  findBotForUser(botId: string, userId: string): BotDto | null;
  createDerivedBotSync(input: CreateDerivedBotInput): BotDto;
  updateBotSync(
    botId: string,
    userId: string,
    patch: BotUpdatePatch,
  ): BotDto | null;
  listSkillsByUserId(userId: string): SkillDto[];
  listSkillsByIds(userId: string, ids: readonly string[]): SkillDto[];
  createSkillSync(input: CreateSkillInput): SkillDto;
  updateSkillSync(
    skillId: string,
    userId: string,
    patch: UpdateSkillPatch,
  ): SkillDto | null;
  setBotSkillIdsSync(
    botId: string,
    userId: string,
    skillIds: readonly string[],
  ): string[];
  listGroupsByUserId(userId: string): GroupDto[];
  createGroupSync(input: CreateGroupInput): GroupDto;
  updateGroupSync(
    groupId: string,
    userId: string,
    patch: GroupUpdatePatch,
  ): GroupDto | null;
  listRoutinesByUserIdSync(userId: string): RoutineRecord[];
  createRoutineSync(input: CreateRoutineInput): RoutineRecord;
  updateRoutineSync(
    routineId: string,
    userId: string,
    patch: UpdateRoutinePatch,
  ): RoutineRecord | null;
  listConnectorsByUserId(userId: string): McpConnectorDto[];
  listSecretsByUserId(userId: string): ExecutionSecretDto[];
  listSecretsByIds(userId: string, ids: readonly string[]): ExecutionSecretDto[];
}

export class InMemoryPortabilityStore {
  constructor(private readonly deps: InMemoryPortabilityDeps) {}

  getPortabilitySnapshot(
    userId: string,
    scope: PortabilityScope,
    botId?: string,
  ): PortabilityWorkspaceSnapshot {
    if (scope === 'bot') {
      if (!botId) {
        throw new PortabilitySourceBotNotFoundError('');
      }
      const bot = this.deps.findBotForUser(botId, userId);
      if (!bot) {
        throw new PortabilitySourceBotNotFoundError(botId);
      }
      if (bot.archivedAt != null) {
        throw new PortabilityArchivedBotError(bot.id);
      }
      const mountedConnectorIds = new Set(bot.connectorIds ?? []);
      return {
        bots: [bot],
        skills: this.deps.listSkillsByIds(userId, bot.skillIds),
        groups: [],
        routines: this.deps
          .listRoutinesByUserIdSync(userId)
          .filter(
            (r) =>
              r.deletedAt === null &&
              r.target.type === 'bot' &&
              r.target.id === bot.id,
          ),
        connectors: this.deps
          .listConnectorsByUserId(userId)
          .filter((c) => mountedConnectorIds.has(c.id)),
        secrets: this.deps.listSecretsByIds(userId, bot.secretIds),
      };
    }

    return {
      bots: this.deps.listBotsByUserId(userId),
      skills: this.deps.listSkillsByUserId(userId),
      groups: this.deps.listGroupsByUserId(userId),
      routines: this.deps.listRoutinesByUserIdSync(userId),
      connectors: this.deps.listConnectorsByUserId(userId),
      secrets: this.deps.listSecretsByUserId(userId),
    };
  }

  /**
   * Executes snapshot read, safety guard, planning, precondition checks, and
   * all Map mutations synchronously in one JS turn (zero intervening awaits) so
   * concurrent requests cannot interleave and failures leave zero partial writes.
   */
  applyWorkspaceBundle(
    userId: string,
    input: ApplyWorkspaceBundleInput,
  ): ApplyWorkspaceBundleResult {
    const now = input.now ?? new Date();
    assertPortableBundleSafe(input.bundle);

    const snapshot = this.getPortabilitySnapshot(userId, 'workspace');
    const plan = buildImportPlan(snapshot, input.bundle, input.mode, now);
    assertImportPlanApplicable(plan);

    const resolvedSkillIdBySlug = new Map<string, string>(
      snapshot.skills.map((s) => [s.slug, s.id]),
    );
    const resolvedBotIdByKey = new Map<string, string>();
    const resolvedGroupIdByKey = new Map<string, string>();

    const createdSkillIds: string[] = [];
    const updatedSkillIds: string[] = [];
    const resolvedSkills: ImportSkillPlanItem[] = [];

    for (const op of plan.skillOps) {
      if (op.planItem.action === 'create') {
        const created = this.deps.createSkillSync({
          userId,
          name: op.source.name,
          slug: op.planItem.targetSlug,
          description: op.source.description,
          content: op.source.content,
        });
        resolvedSkillIdBySlug.set(op.planItem.targetSlug, created.id);
        createdSkillIds.push(created.id);
        resolvedSkills.push({ ...op.planItem, resolvedSkillId: created.id });
      } else {
        const existingId = op.planItem.existingSkillId!;
        if (op.modifiedInPlace) {
          this.deps.updateSkillSync(existingId, userId, {
            name: op.source.name,
            description: op.source.description,
            content: op.source.content,
          });
        }
        resolvedSkillIdBySlug.set(op.planItem.targetSlug, existingId);
        updatedSkillIds.push(existingId);
        resolvedSkills.push({ ...op.planItem, resolvedSkillId: existingId });
      }
    }

    const createdBotIds: string[] = [];
    const updatedBotIds: string[] = [];
    const resolvedBots: ImportBotPlanItem[] = [];

    for (const op of plan.botOps) {
      const desiredSkillIds = Array.from(
        new Set(
          op.desiredSkillSlugs
            .map((slug) => resolvedSkillIdBySlug.get(slug))
            .filter((id): id is string => id !== undefined),
        ),
      );

      if (op.planItem.action === 'create') {
        const created = this.deps.createDerivedBotSync({
          userId,
          name: op.planItem.targetName,
          description: op.source.description,
          avatar: op.source.avatar,
          systemPrompt: op.source.systemPrompt,
          memoryNotes: '',
          executionEnabled: op.source.executionEnabled,
          webSearchEnabled: op.source.webSearchEnabled,
          targetPreference: op.source.targetPreference,
          preferredMachineId: null,
          modelTier: op.modelTier,
          maxSteps: op.maxSteps,
          maxSpendUsd: op.maxSpendUsd,
        });
        if (desiredSkillIds.length > 0) {
          this.deps.setBotSkillIdsSync(created.id, userId, desiredSkillIds);
        }
        resolvedBotIdByKey.set(op.planItem.bundleKey, created.id);
        createdBotIds.push(created.id);
        resolvedBots.push({ ...op.planItem, resolvedBotId: created.id });
      } else {
        const existingId = op.planItem.existingBotId!;
        this.deps.updateBotSync(existingId, userId, {
          name: op.planItem.targetName,
          description: op.source.description,
          avatar: op.source.avatar,
          systemPrompt: op.source.systemPrompt,
          executionEnabled: op.source.executionEnabled,
          webSearchEnabled: op.source.webSearchEnabled,
          targetPreference: op.source.targetPreference,
          modelTier: op.modelTier,
          maxSteps: op.maxSteps,
          maxSpendUsd: op.maxSpendUsd,
        });
        this.deps.setBotSkillIdsSync(existingId, userId, desiredSkillIds);
        resolvedBotIdByKey.set(op.planItem.bundleKey, existingId);
        updatedBotIds.push(existingId);
        resolvedBots.push({ ...op.planItem, resolvedBotId: existingId });
      }
    }

    const createdGroupIds: string[] = [];
    const updatedGroupIds: string[] = [];
    const resolvedGroups: ImportGroupPlanItem[] = [];

    for (const op of plan.groupOps) {
      const memberBotIds = Array.from(
        new Set(
          op.memberBotKeys
            .map((key) => resolvedBotIdByKey.get(key))
            .filter((id): id is string => id !== undefined),
        ),
      );
      if (op.planItem.action === 'create') {
        const created = this.deps.createGroupSync({
          userId,
          name: op.planItem.targetName,
          description: op.source.description,
          memberBotIds,
        });
        resolvedGroupIdByKey.set(op.planItem.bundleKey, created.id);
        createdGroupIds.push(created.id);
        resolvedGroups.push({ ...op.planItem, resolvedGroupId: created.id });
      } else {
        const existingId = op.planItem.existingGroupId!;
        this.deps.updateGroupSync(existingId, userId, {
          name: op.planItem.targetName,
          description: op.source.description,
          memberBotIds,
        });
        resolvedGroupIdByKey.set(op.planItem.bundleKey, existingId);
        updatedGroupIds.push(existingId);
        resolvedGroups.push({ ...op.planItem, resolvedGroupId: existingId });
      }
    }

    const createdRoutineIds: string[] = [];
    const updatedRoutineIds: string[] = [];
    const resolvedRoutines: ImportRoutinePlanItem[] = [];

    for (const op of plan.routineOps) {
      const target = resolveRoutineTargetForWrite(
        op,
        resolvedBotIdByKey,
        resolvedGroupIdByKey,
      );
      const trig = resolveRoutineTriggerForWrite(op.triggerPlan);

      if (op.planItem.action === 'create') {
        const created = this.deps.createRoutineSync({
          userId,
          name: op.planItem.name,
          prompt: op.source.prompt,
          target,
          modelTier: op.modelTier,
          maxSteps: op.maxSteps,
          maxSpendUsd: op.maxSpendUsd,
          trigger: trig.trigger,
          webhookTokenHash: trig.webhookTokenHash,
          enabled: op.enabled,
          nextRunAt: trig.nextRunAt,
          now,
        });
        createdRoutineIds.push(created.id);
        resolvedRoutines.push({
          ...op.planItem,
          resolvedRoutineId: created.id,
        });
      } else {
        const existingId = op.planItem.existingRoutineId!;
        this.deps.updateRoutineSync(existingId, userId, {
          name: op.planItem.name,
          prompt: op.source.prompt,
          target,
          modelTier: op.modelTier,
          maxSteps: op.maxSteps,
          maxSpendUsd: op.maxSpendUsd,
          trigger: trig.trigger,
          webhookTokenHash: trig.webhookTokenHash,
          enabled: op.enabled,
          nextRunAt: trig.nextRunAt,
          now,
        });
        updatedRoutineIds.push(existingId);
        resolvedRoutines.push({
          ...op.planItem,
          resolvedRoutineId: existingId,
        });
      }
    }

    return assembleApplyWorkspaceBundleResult({
      plan,
      resolvedSkills,
      resolvedBots,
      resolvedGroups,
      resolvedRoutines,
      createdBotIds,
      updatedBotIds,
      createdSkillIds,
      updatedSkillIds,
      createdGroupIds,
      updatedGroupIds,
      createdRoutineIds,
      updatedRoutineIds,
    });
  }
}

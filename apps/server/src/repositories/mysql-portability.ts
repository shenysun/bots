import { randomUUID } from 'node:crypto';
import type {
  ImportBotPlanItem,
  ImportGroupPlanItem,
  ImportRoutinePlanItem,
  ImportSkillPlanItem,
  PortabilityScope,
} from '@bots/protocol';
import { and, eq, isNull } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import {
  botsBotSkills,
  botsBots,
  botsGroupMembers,
  botsGroups,
  botsRoutines,
  botsSkills,
} from '../db/schema.js';
import { assertPortableBundleSafe } from '../portability/bundle-safety.js';
import { buildImportPlan } from '../portability/import-planner.js';
import type { PortabilityWorkspaceSnapshot } from '../portability/types.js';
import { normalizeMaxStepsInput, optionalUsdToSpendCents } from './mappers.js';
import {
  loadSingleBotSnapshotTx,
  loadWorkspaceSnapshotTx,
} from './mysql-portability-snapshot.js';
import {
  routineTriggerToColumns,
  serializeMentionBotIds,
} from './mysql-routines.js';
import { lockUserRow } from './mysql-user-lock.js';
import {
  assembleApplyWorkspaceBundleResult,
  assertImportPlanApplicable,
  PortabilitySourceBotNotFoundError,
  resolveRoutineTargetForWrite,
  resolveRoutineTriggerForWrite,
  type ApplyWorkspaceBundleInput,
  type ApplyWorkspaceBundleResult,
} from './portability-types.js';

export class MysqlPortabilityStore {
  constructor(private readonly db: MySql2Database) {}

  async getPortabilitySnapshot(
    userId: string,
    scope: PortabilityScope,
    botId?: string,
  ): Promise<PortabilityWorkspaceSnapshot> {
    if (scope === 'bot') {
      if (!botId) {
        throw new PortabilitySourceBotNotFoundError('');
      }
      return this.db.transaction((tx) =>
        loadSingleBotSnapshotTx(tx, userId, botId),
      );
    }
    return this.db.transaction((tx) => loadWorkspaceSnapshotTx(tx, userId));
  }

  async applyWorkspaceBundle(
    userId: string,
    input: ApplyWorkspaceBundleInput,
  ): Promise<ApplyWorkspaceBundleResult> {
    const now = input.now ?? new Date();

    return this.db.transaction(async (tx) => {
      await lockUserRow(tx, userId);
      assertPortableBundleSafe(input.bundle);

      const snapshot = await loadWorkspaceSnapshotTx(tx, userId);
      const plan = buildImportPlan(snapshot, input.bundle, input.mode, now);
      assertImportPlanApplicable(plan);

      const existingSkillUpdatedAtById = new Map<string, number>(
        snapshot.skills.map((s) => [s.id, Date.parse(s.updatedAt)]),
      );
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
          const skillId = randomUUID();
          await tx.insert(botsSkills).values({
            id: skillId,
            userId,
            name: op.source.name.trim(),
            slug: op.planItem.targetSlug,
            description: op.source.description.trim(),
            content: op.source.content,
            deletedAt: null,
            createdAt: now,
            updatedAt: now,
          });
          resolvedSkillIdBySlug.set(op.planItem.targetSlug, skillId);
          createdSkillIds.push(skillId);
          resolvedSkills.push({ ...op.planItem, resolvedSkillId: skillId });
        } else {
          const existingId = op.planItem.existingSkillId!;
          if (op.modifiedInPlace) {
            const prevMs = existingSkillUpdatedAtById.get(existingId);
            const nextUpdatedAt = new Date(
              Math.max(
                now.getTime(),
                prevMs !== undefined && !Number.isNaN(prevMs)
                  ? prevMs + 1
                  : now.getTime(),
              ),
            );
            await tx
              .update(botsSkills)
              .set({
                name: op.source.name.trim(),
                description: op.source.description.trim(),
                content: op.source.content,
                updatedAt: nextUpdatedAt,
              })
              .where(
                and(
                  eq(botsSkills.id, existingId),
                  eq(botsSkills.userId, userId),
                  isNull(botsSkills.deletedAt),
                ),
              );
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
          const botId = randomUUID();
          await tx.insert(botsBots).values({
            id: botId,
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
            maxStepsPerRun: normalizeMaxStepsInput(op.maxSteps),
            maxSpendCents: optionalUsdToSpendCents(op.maxSpendUsd),
            isDefault: false,
            sdkSessionId: null,
            archivedAt: null,
            deletedAt: null,
            createdAt: now,
            updatedAt: now,
          });
          if (desiredSkillIds.length > 0) {
            await tx.insert(botsBotSkills).values(
              desiredSkillIds.map((skillId) => ({
                botId,
                skillId,
                createdAt: now,
              })),
            );
          }
          resolvedBotIdByKey.set(op.planItem.bundleKey, botId);
          createdBotIds.push(botId);
          resolvedBots.push({ ...op.planItem, resolvedBotId: botId });
        } else {
          const existingId = op.planItem.existingBotId!;
          await tx
            .update(botsBots)
            .set({
              name: op.planItem.targetName,
              description: op.source.description,
              avatar: op.source.avatar,
              systemPrompt: op.source.systemPrompt,
              executionEnabled: op.source.executionEnabled,
              webSearchEnabled: op.source.webSearchEnabled,
              targetPreference: op.source.targetPreference,
              modelTier: op.modelTier,
              maxStepsPerRun: normalizeMaxStepsInput(op.maxSteps),
              maxSpendCents: optionalUsdToSpendCents(op.maxSpendUsd),
              updatedAt: now,
            })
            .where(
              and(
                eq(botsBots.id, existingId),
                eq(botsBots.userId, userId),
                isNull(botsBots.deletedAt),
              ),
            );
          await tx
            .delete(botsBotSkills)
            .where(eq(botsBotSkills.botId, existingId));
          if (desiredSkillIds.length > 0) {
            await tx.insert(botsBotSkills).values(
              desiredSkillIds.map((skillId) => ({
                botId: existingId,
                skillId,
                createdAt: now,
              })),
            );
          }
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
          const groupId = randomUUID();
          await tx.insert(botsGroups).values({
            id: groupId,
            userId,
            name: op.planItem.targetName,
            description: op.source.description.trim(),
            archivedAt: null,
            deletedAt: null,
            createdAt: now,
            updatedAt: now,
          });
          await tx.insert(botsGroupMembers).values(
            memberBotIds.map((botId, position) => ({
              groupId,
              botId,
              position,
              createdAt: now,
            })),
          );
          resolvedGroupIdByKey.set(op.planItem.bundleKey, groupId);
          createdGroupIds.push(groupId);
          resolvedGroups.push({ ...op.planItem, resolvedGroupId: groupId });
        } else {
          const existingId = op.planItem.existingGroupId!;
          await tx
            .update(botsGroups)
            .set({
              name: op.planItem.targetName,
              description: op.source.description.trim(),
              updatedAt: now,
            })
            .where(
              and(
                eq(botsGroups.id, existingId),
                eq(botsGroups.userId, userId),
                isNull(botsGroups.deletedAt),
              ),
            );
          await tx
            .delete(botsGroupMembers)
            .where(eq(botsGroupMembers.groupId, existingId));
          await tx.insert(botsGroupMembers).values(
            memberBotIds.map((botId, position) => ({
              groupId: existingId,
              botId,
              position,
              createdAt: now,
            })),
          );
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
        const trigCols = routineTriggerToColumns(trig.trigger);

        if (op.planItem.action === 'create') {
          const routineId = randomUUID();
          await tx.insert(botsRoutines).values({
            id: routineId,
            userId,
            name: op.planItem.name,
            prompt: op.source.prompt,
            targetType: target.type,
            targetId: target.id,
            mentionBotIdsJson: serializeMentionBotIds(target.mentionBotIds),
            modelTier: op.modelTier,
            maxStepsPerRun: normalizeMaxStepsInput(op.maxSteps),
            maxSpendCents: optionalUsdToSpendCents(op.maxSpendUsd),
            ...trigCols,
            webhookTokenHash: trig.webhookTokenHash,
            enabled: op.enabled,
            nextRunAt: trig.nextRunAt,
            lastRunAt: null,
            lastRunStatus: null,
            lastError: null,
            consecutiveFailures: 0,
            deletedAt: null,
            createdAt: now,
            updatedAt: now,
          });
          createdRoutineIds.push(routineId);
          resolvedRoutines.push({
            ...op.planItem,
            resolvedRoutineId: routineId,
          });
        } else {
          const existingId = op.planItem.existingRoutineId!;
          await tx
            .update(botsRoutines)
            .set({
              name: op.planItem.name,
              prompt: op.source.prompt,
              targetType: target.type,
              targetId: target.id,
              mentionBotIdsJson: serializeMentionBotIds(target.mentionBotIds),
              modelTier: op.modelTier,
              maxStepsPerRun: normalizeMaxStepsInput(op.maxSteps),
              maxSpendCents: optionalUsdToSpendCents(op.maxSpendUsd),
              ...trigCols,
              webhookTokenHash: trig.webhookTokenHash,
              enabled: op.enabled,
              nextRunAt: trig.nextRunAt,
              updatedAt: now,
            })
            .where(
              and(
                eq(botsRoutines.id, existingId),
                eq(botsRoutines.userId, userId),
                isNull(botsRoutines.deletedAt),
              ),
            );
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
    });
  }
}

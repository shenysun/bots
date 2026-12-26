import {
  ModelTierSchema,
  RunBudgetMaxSpendUsdSchema,
  RunBudgetMaxStepsSchema,
  TargetPreferenceSchema,
} from '@bots/protocol';
import { z } from 'zod';
import { purgeAttachmentsForScope } from '../attachments/cleanup.js';
import { captureChannelBroadcastOnChange } from '../channels/channel-broadcast.js';
import { deleteGroupMessages } from '../orchestrator/group-history.js';
import { formatModelTierSelectionWarning } from '../orchestrator/model-tiers.js';
import {
  ConnectorNotFoundError,
  DefaultBotProtectedError,
} from '../repositories/types.js';
import { broadcastDigestSettingsIfChanged } from '../routines/digest-wiring.js';
import { captureRoutineBroadcastOnChange } from '../routines/routine-broadcast.js';
import {
  isBotBudgetCreateEscalated,
  isBotBudgetUpdateEscalated,
} from './self-config-budget-guard.js';
import type {
  SelfConfigToolContext,
  SelfConfigToolResult,
} from './self-config-mcp.js';

export const UpdateSelfBotShape = {
  botId: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  avatar: z.string().trim().min(1).max(64).optional(),
  systemPrompt: z.string().trim().min(1).max(16_000).optional(),
  memoryNotes: z.string().max(16_000).optional(),
  executionEnabled: z.boolean().optional(),
  webSearchEnabled: z.boolean().optional(),
  targetPreference: TargetPreferenceSchema.optional(),
  preferredMachineId: z.string().trim().min(1).max(64).nullable().optional(),
  modelTier: ModelTierSchema.nullable().optional(),
  maxSteps: RunBudgetMaxStepsSchema.nullable().optional(),
  maxSpendUsd: RunBudgetMaxSpendUsdSchema.nullable().optional(),
  connectorIds: z.array(z.string().trim().min(1)).max(50).optional(),
  continueAfterApply: z.boolean().optional(),
};

export const CreateBotShape = {
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  avatar: z.string().trim().min(1).max(64).optional(),
  systemPrompt: z.string().trim().min(1).max(16_000),
  memoryNotes: z.string().max(16_000).optional(),
  executionEnabled: z.boolean().optional(),
  webSearchEnabled: z.boolean().optional(),
  targetPreference: TargetPreferenceSchema.optional(),
  preferredMachineId: z.string().trim().min(1).max(64).nullable().optional(),
  modelTier: ModelTierSchema.nullable().optional(),
  maxSteps: RunBudgetMaxStepsSchema.nullable().optional(),
  maxSpendUsd: RunBudgetMaxSpendUsdSchema.nullable().optional(),
  connectorIds: z.array(z.string().trim().min(1)).max(50).optional(),
  continueAfterApply: z.boolean().optional(),
};

export const ResetSelfBotShape = {
  botId: z.string().trim().min(1).max(64).optional(),
  confirmReset: z.literal(true),
  continueAfterApply: z.boolean().optional(),
};

export const DeleteBotShape = {
  botId: z.string().trim().min(1).max(64),
  userConfirmed: z.literal(true),
};

const UpdateSelfBotSchema = z
  .object(UpdateSelfBotShape)
  .refine(
    (v) =>
      v.name !== undefined ||
      v.description !== undefined ||
      v.avatar !== undefined ||
      v.systemPrompt !== undefined ||
      v.memoryNotes !== undefined ||
      v.executionEnabled !== undefined ||
      v.webSearchEnabled !== undefined ||
      v.targetPreference !== undefined ||
      v.preferredMachineId !== undefined ||
      v.modelTier !== undefined ||
      v.maxSteps !== undefined ||
      v.maxSpendUsd !== undefined ||
      v.connectorIds !== undefined,
    { message: 'At least one field must be provided to update_self_bot' },
  );

const CreateBotSchema = z.object(CreateBotShape);
const ResetSelfBotSchema = z.object(ResetSelfBotShape);
const DeleteBotSchema = z.object(DeleteBotShape);

export async function handleUpdateSelfBot(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = UpdateSelfBotSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const { botId, connectorIds, continueAfterApply, ...botPatch } = parsed.data;
  const targetBotId = botId ?? ctx.currentBotId;
  const mutatesPersona =
    botPatch.systemPrompt !== undefined || botPatch.memoryNotes !== undefined;
  const mutatesBudget =
    botPatch.maxSteps !== undefined || botPatch.maxSpendUsd !== undefined;

  if (mutatesPersona || (mutatesBudget && ctx.guardRoutineWrite)) {
    const existing = await ctx.repository.findBotByIdForUser(
      targetBotId,
      ctx.userId,
    );
    if (!existing) {
      return {
        ok: false,
        code: 'BOT_NOT_FOUND',
        message: `Bot not found: ${targetBotId}`,
      };
    }
    const requiresGuard =
      mutatesPersona ||
      isBotBudgetUpdateEscalated(existing, botPatch, ctx.runBudgetDefaults);
    if (requiresGuard) {
      const blocked = await ctx.guardRoutineWrite?.(
        'update_self_bot',
        parsed.data,
      );
      if (blocked) {
        return blocked;
      }
    }
  }

  let updated;
  try {
    updated = await ctx.repository.updateBot(targetBotId, ctx.userId, {
      ...botPatch,
      ...(connectorIds !== undefined ? { connectorIds } : {}),
    });
  } catch (err) {
    if (err instanceof ConnectorNotFoundError) {
      return {
        ok: false,
        code: 'CONNECTOR_NOT_FOUND',
        message: err.message,
      };
    }
    throw err;
  }
  if (!updated) {
    return {
      ok: false,
      code: 'BOT_NOT_FOUND',
      message: `Bot not found: ${targetBotId}`,
    };
  }
  await ctx.onBotMutated?.(updated.id);
  if (continueAfterApply) {
    ctx.onContinuationRequested?.();
  }
  const bots = await ctx.repository.listBotsByUserId(ctx.userId);
  ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });
  return {
    ok: true,
    code: 'BOT_UPDATED',
    message: `Updated Bot "${updated.name}".${formatModelTierSelectionWarning(parsed.data.modelTier, ctx.modelTiers, ctx.modelTierPreflight)}`,
    data: { bot: updated },
  };
}

export async function handleCreateBot(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = CreateBotSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  if (
    ctx.guardRoutineWrite &&
    isBotBudgetCreateEscalated(parsed.data, ctx.runBudgetDefaults)
  ) {
    const blocked = await ctx.guardRoutineWrite('create_bot', parsed.data);
    if (blocked) {
      return blocked;
    }
  }
  const { connectorIds, continueAfterApply, ...createFields } = parsed.data;
  let created;
  try {
    created = await ctx.repository.createDerivedBot({
      userId: ctx.userId,
      ...createFields,
      ...(connectorIds !== undefined ? { connectorIds } : {}),
    });
  } catch (err) {
    if (err instanceof ConnectorNotFoundError) {
      return {
        ok: false,
        code: 'CONNECTOR_NOT_FOUND',
        message: err.message,
      };
    }
    throw err;
  }
  const finalBot = created.bot;
  if (continueAfterApply === true) {
    ctx.onContinuationRequested?.();
  }
  ctx.registry.broadcastToUser(ctx.userId, 'bots.created', {
    bot: finalBot,
  });
  return {
    ok: true,
    code: 'BOT_CREATED',
    message: `Created derived Bot "${finalBot.name}".${formatModelTierSelectionWarning(parsed.data.modelTier, ctx.modelTiers, ctx.modelTierPreflight)}`,
    data: { bot: finalBot },
  };
}

export async function handleResetSelfBot(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = ResetSelfBotSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      message:
        'reset_self_bot requires confirmReset: true after explicit verbal confirmation from the user.',
    };
  }
  const targetBotId = parsed.data.botId ?? ctx.currentBotId;
  const existing = await ctx.repository.findBotByIdForUser(
    targetBotId,
    ctx.userId,
  );
  if (!existing) {
    return {
      ok: false,
      code: 'BOT_NOT_FOUND',
      message: `Bot not found: ${targetBotId}`,
    };
  }
  const blocked = await ctx.guardRoutineWrite?.('reset_self_bot', parsed.data);
  if (blocked) {
    return blocked;
  }
  const hadSkills = existing.skillIds.length > 0;
  const reset = await ctx.repository.resetBotToDefaults(
    targetBotId,
    ctx.userId,
  );
  if (!reset) {
    return {
      ok: false,
      code: 'BOT_NOT_FOUND',
      message: `Bot not found: ${targetBotId}`,
    };
  }
  await ctx.memoryProvider?.clearBotMemories(ctx.userId, reset.id);
  await ctx.onBotMutated?.(reset.id);
  await ctx.onSessionInvalidated?.(reset.id);
  if (parsed.data.continueAfterApply) {
    ctx.onContinuationRequested?.();
  }
  const [bots, skills] = await Promise.all([
    ctx.repository.listBotsByUserId(ctx.userId),
    hadSkills
      ? ctx.repository.listSkillsByUserId(ctx.userId)
      : Promise.resolve(null),
  ]);
  ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });
  ctx.registry.broadcastToUser(ctx.userId, 'memories.updated', {
    scope: 'bot',
    botId: reset.id,
    memories: [],
  });
  if (skills) {
    ctx.registry.broadcastToUser(ctx.userId, 'skills.updated', { skills });
  }
  return {
    ok: true,
    code: 'BOT_RESET',
    message: `Reset Bot "${reset.name}" to factory defaults and cleared memoryNotes.`,
    data: { bot: reset },
  };
}

export async function handleDeleteBot(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = DeleteBotSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      message:
        'delete_bot requires a valid botId and userConfirmed: true after explicit verbal confirmation from the user.',
    };
  }

  const target = await ctx.repository.findBotByIdForUser(
    parsed.data.botId,
    ctx.userId,
  );
  if (!target) {
    return {
      ok: false,
      code: 'BOT_NOT_FOUND',
      message: `Bot not found: ${parsed.data.botId}`,
    };
  }
  if (target.isDefault) {
    return {
      ok: false,
      code: 'DEFAULT_BOT_PROTECTED',
      message:
        'The default main Bot cannot be deleted. Offer or run reset_self_bot to restore factory defaults and clear memoryNotes instead.',
    };
  }
  const blocked = await ctx.guardRoutineWrite?.('delete_bot', parsed.data);
  if (blocked) {
    return blocked;
  }

  const notifyRoutinesIfChanged = await captureRoutineBroadcastOnChange(
    ctx.repository,
    ctx.registry,
    ctx.userId,
    ctx.routineRuntime?.buildWebhookUrlForId,
  );
  const notifyChannelsIfChanged = await captureChannelBroadcastOnChange(
    ctx.repository,
    ctx.registry,
    ctx.userId,
  );
  const beforeDigest = await ctx.repository.digest.getByUserId(ctx.userId);
  try {
    const deleted = await ctx.repository.deleteBot(target.id, ctx.userId);
    if (!deleted) {
      return {
        ok: false,
        code: 'BOT_NOT_FOUND',
        message: `Bot not found: ${target.id}`,
      };
    }
  } catch (err) {
    if (err instanceof DefaultBotProtectedError) {
      return {
        ok: false,
        code: 'DEFAULT_BOT_PROTECTED',
        message:
          'The default main Bot cannot be deleted. Offer or run reset_self_bot to restore factory defaults and clear memoryNotes instead.',
      };
    }
    throw err;
  }

  await ctx.memoryProvider?.clearBotMemories(ctx.userId, target.id);
  await ctx.onBotMutated?.(target.id);
  await ctx.onSessionInvalidated?.(target.id);
  const { updatedGroups, deletedGroupIds } =
    await ctx.repository.removeBotFromGroups(target.id, ctx.userId);
  if (ctx.attachmentStorage) {
    await purgeAttachmentsForScope('thread', target.id, {
      repository: ctx.repository,
      attachmentStorage: ctx.attachmentStorage,
    });
  }
  for (const groupId of deletedGroupIds) {
    await deleteGroupMessages(ctx.repository, groupId);
    if (ctx.attachmentStorage) {
      await purgeAttachmentsForScope('group', groupId, {
        repository: ctx.repository,
        attachmentStorage: ctx.attachmentStorage,
      });
    }
    await ctx.onGroupDeleted?.(groupId);
  }
  const skills =
    target.skillIds.length > 0
      ? await ctx.repository.listSkillsByUserId(ctx.userId)
      : null;
  ctx.registry.broadcastToUser(ctx.userId, 'bots.deleted', {
    botId: target.id,
  });
  ctx.registry.broadcastToUser(ctx.userId, 'memories.updated', {
    scope: 'bot',
    botId: target.id,
    memories: [],
  });
  if (skills) {
    ctx.registry.broadcastToUser(ctx.userId, 'skills.updated', { skills });
  }
  for (const group of updatedGroups) {
    ctx.registry.broadcastToUser(ctx.userId, 'groups.updated', { group });
  }
  for (const groupId of deletedGroupIds) {
    ctx.registry.broadcastToUser(ctx.userId, 'groups.deleted', { groupId });
  }
  await notifyRoutinesIfChanged();
  await notifyChannelsIfChanged();
  await broadcastDigestSettingsIfChanged(
    {
      repository: ctx.repository,
      registry: ctx.registry,
      schedulerEnabled: ctx.routineRuntime?.digestSchedulerEnabled,
    },
    ctx.userId,
    beforeDigest,
  );
  return {
    ok: true,
    code: 'BOT_DELETED',
    message: `Soft-deleted derived Bot "${target.name}".`,
    data: { botId: target.id },
  };
}

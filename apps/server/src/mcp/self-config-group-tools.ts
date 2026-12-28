import { z } from 'zod';
import { purgeAttachmentsForScope } from '../attachments/cleanup.js';
import { captureChannelBroadcastOnChange } from '../channels/channel-broadcast.js';
import { deleteGroupMessages } from '../orchestrator/group-history.js';
import { InvalidGroupMembersError } from '../repositories/types.js';
import { broadcastDigestSettingsIfChanged } from '../routines/digest-wiring.js';
import { captureRoutineBroadcastOnChange } from '../routines/routine-broadcast.js';
import type {
  SelfConfigToolContext,
  SelfConfigToolResult,
} from './self-config-mcp.js';

export const ListBotsShape = {};

export const ListGroupsShape = {};

export const CreateGroupShape = {
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  memberBotIds: z.array(z.string().trim().min(1).max(64)).min(1).max(20).optional(),
};

export const UpdateGroupShape = {
  groupId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  memberBotIds: z.array(z.string().trim().min(1).max(64)).min(1).max(20).optional(),
};

export const DeleteGroupShape = {
  groupId: z.string().trim().min(1).max(64),
  userConfirmed: z.literal(true),
};

const CreateGroupSchema = z.object(CreateGroupShape);

const UpdateGroupSchema = z
  .object(UpdateGroupShape)
  .refine(
    (v) =>
      v.name !== undefined ||
      v.description !== undefined ||
      v.memberBotIds !== undefined,
    { message: 'At least one field (name, description, or memberBotIds) must be provided to update_group' },
  );

const DeleteGroupSchema = z.object(DeleteGroupShape);

export async function handleListBots(
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const bots = await ctx.repository.listBotsByUserId(ctx.userId);
  return {
    ok: true,
    code: 'BOTS_LISTED',
    message: `Found ${bots.length} Bot(s).`,
    data: {
      currentBotId: ctx.currentBotId,
      bots: bots.map((b) => ({
        id: b.id,
        name: b.name,
        description: b.description,
        isDefault: b.isDefault,
        avatar: b.avatar,
        targetPreference: b.targetPreference,
        preferredMachineId: b.preferredMachineId ?? null,
        modelTier: b.modelTier ?? null,
        maxSteps: b.maxSteps ?? null,
        maxSpendUsd: b.maxSpendUsd ?? null,
        connectorIds: b.connectorIds ?? [],
        archivedAt: b.archivedAt ?? null,
      })),
    },
  };
}

export async function handleListGroups(
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const groups = await ctx.repository.listGroupsByUserId(ctx.userId);
  return {
    ok: true,
    code: 'GROUPS_LISTED',
    message: `Found ${groups.length} group(s).`,
    data: { groups },
  };
}

export async function handleCreateGroup(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = CreateGroupSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const memberBotIds = parsed.data.memberBotIds ?? [ctx.currentBotId];
  try {
    const group = await ctx.repository.createGroup({
      userId: ctx.userId,
      name: parsed.data.name,
      description: parsed.data.description,
      memberBotIds,
    });
    ctx.registry.broadcastToUser(ctx.userId, 'groups.created', { group });
    return {
      ok: true,
      code: 'GROUP_CREATED',
      message: `Created group "${group.name}" with ${group.memberBotIds.length} Bot member(s).`,
      data: { group },
    };
  } catch (err) {
    if (err instanceof InvalidGroupMembersError) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: err.message,
      };
    }
    throw err;
  }
}

export async function handleUpdateGroup(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = UpdateGroupSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const { groupId, ...patch } = parsed.data;
  try {
    const group = await ctx.repository.updateGroup(groupId, ctx.userId, patch);
    if (!group) {
      return {
        ok: false,
        code: 'GROUP_NOT_FOUND',
        message: `Group not found: ${groupId}`,
      };
    }
    ctx.registry.broadcastToUser(ctx.userId, 'groups.updated', { group });
    return {
      ok: true,
      code: 'GROUP_UPDATED',
      message: `Updated group "${group.name}".`,
      data: { group },
    };
  } catch (err) {
    if (err instanceof InvalidGroupMembersError) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: err.message,
      };
    }
    throw err;
  }
}

export async function handleDeleteGroup(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = DeleteGroupSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      message:
        'delete_group requires a valid groupId and userConfirmed: true after explicit verbal confirmation from the user.',
    };
  }
  const existing = await ctx.repository.findGroupByIdForUser(
    parsed.data.groupId,
    ctx.userId,
  );
  if (!existing) {
    return {
      ok: false,
      code: 'GROUP_NOT_FOUND',
      message: `Group not found: ${parsed.data.groupId}`,
    };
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
  const deleted = await ctx.repository.deleteGroup(existing.id, ctx.userId);
  if (!deleted) {
    return {
      ok: false,
      code: 'GROUP_NOT_FOUND',
      message: `Group not found: ${existing.id}`,
    };
  }
  await deleteGroupMessages(ctx.repository, existing.id);
  if (ctx.attachmentStorage) {
    await purgeAttachmentsForScope('group', existing.id, {
      repository: ctx.repository,
      attachmentStorage: ctx.attachmentStorage,
    });
  }
  await ctx.onGroupDeleted?.(existing.id);
  ctx.registry.broadcastToUser(ctx.userId, 'groups.deleted', {
    groupId: existing.id,
  });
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
    code: 'GROUP_DELETED',
    message: `Deleted group "${existing.name}".`,
    data: { groupId: existing.id },
  };
}

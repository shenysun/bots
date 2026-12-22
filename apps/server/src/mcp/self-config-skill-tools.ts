import { randomUUID } from 'node:crypto';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import {
  MAX_SKILLS_PER_BOT,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  SKILL_SLUG_MAX_LENGTH,
  SKILL_SLUG_PATTERN,
  SkillContentSchema,
  SkillSlugSchema,
  type SkillDto,
} from '@bots/protocol';
import { z } from 'zod';
import {
  DuplicateSkillSlugError,
  SkillLimitExceededError,
  SkillValidationError,
} from '../repositories/types.js';
import type {
  SelfConfigToolContext,
  SelfConfigToolDispatcher,
  SelfConfigToolResult,
} from './self-config-mcp.js';

export const SELF_CONFIG_SKILL_TOOL_NAMES = [
  'list_skills',
  'create_skill',
  'update_skill',
  'delete_skill',
  'set_bot_skills',
] as const;

export type SelfConfigSkillToolName =
  (typeof SELF_CONFIG_SKILL_TOOL_NAMES)[number];

export const ListSkillsShape = {
  skillId: z.string().trim().min(1).max(64).optional(),
  slug: z.string().trim().min(1).max(SKILL_SLUG_MAX_LENGTH).optional(),
  includeContent: z.boolean().optional(),
};

export const CreateSkillShape = {
  name: z.string().trim().min(1).max(SKILL_NAME_MAX_LENGTH),
  slug: SkillSlugSchema.optional(),
  description: z.string().trim().max(SKILL_DESCRIPTION_MAX_LENGTH),
  content: SkillContentSchema,
  mountBotIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  continueAfterApply: z.boolean().optional(),
};

export const UpdateSkillShape = {
  skillId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(SKILL_NAME_MAX_LENGTH).optional(),
  slug: SkillSlugSchema.optional(),
  description: z.string().trim().max(SKILL_DESCRIPTION_MAX_LENGTH).optional(),
  content: SkillContentSchema.optional(),
  continueAfterApply: z.boolean().optional(),
};

export const DeleteSkillShape = {
  skillId: z.string().trim().min(1).max(64),
  userConfirmed: z.literal(true),
};

export const SetBotSkillsShape = {
  botId: z.string().trim().min(1).max(64).optional(),
  skillIds: z.array(z.string().trim().min(1).max(64)).max(100),
  continueAfterApply: z.boolean().optional(),
};

const ListSkillsSchema = z.object(ListSkillsShape);
const CreateSkillSchema = z.object(CreateSkillShape);
const UpdateSkillSchema = z
  .object(UpdateSkillShape)
  .refine(
    (v) =>
      v.name !== undefined ||
      v.slug !== undefined ||
      v.description !== undefined ||
      v.content !== undefined,
    { message: 'At least one field must be provided to update_skill' },
  );
const DeleteSkillSchema = z.object(DeleteSkillShape);
const SetBotSkillsSchema = z.object(SetBotSkillsShape);

function formatSkillSummary(skill: SkillDto, includeContent: boolean) {
  return {
    id: skill.id,
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    mountedBotIds: skill.mountedBotIds,
    updatedAt: skill.updatedAt,
    ...(includeContent ? { content: skill.content } : {}),
  };
}

function normalizeSlugBase(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SKILL_SLUG_MAX_LENGTH)
    .replace(/-+$/g, '');
  if (ascii.length > 0 && SKILL_SLUG_PATTERN.test(ascii)) {
    return ascii;
  }
  return `skill-${randomUUID().slice(0, 8)}`;
}

async function deriveUniqueSkillSlug(
  name: string,
  userId: string,
  ctx: SelfConfigToolContext,
): Promise<string> {
  const base = normalizeSlugBase(name);
  const existing = await ctx.repository.listSkillsByUserId(userId);
  const usedSlugs = new Set(existing.map((s) => s.slug));
  if (!usedSlugs.has(base)) {
    return base;
  }
  for (let suffix = 2; suffix <= 999; suffix += 1) {
    const suffixStr = `-${suffix}`;
    const trimmedBase = base
      .slice(0, SKILL_SLUG_MAX_LENGTH - suffixStr.length)
      .replace(/-+$/g, '');
    const candidate = `${trimmedBase || 'skill'}${suffixStr}`;
    if (!usedSlugs.has(candidate) && SKILL_SLUG_PATTERN.test(candidate)) {
      return candidate;
    }
  }
  return `skill-${randomUUID().slice(0, 8)}`;
}

function mapSkillRepoError(err: unknown): SelfConfigToolResult | null {
  if (err instanceof DuplicateSkillSlugError) {
    return { ok: false, code: 'CONFLICT', message: err.message };
  }
  if (err instanceof SkillValidationError) {
    return { ok: false, code: 'VALIDATION_ERROR', message: err.message };
  }
  if (err instanceof SkillLimitExceededError) {
    return { ok: false, code: 'SKILL_LIMIT_EXCEEDED', message: err.message };
  }
  return null;
}

export async function handleListSkills(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = ListSkillsSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const includeContent = parsed.data.includeContent === true;
  if (parsed.data.skillId !== undefined || parsed.data.slug !== undefined) {
    const skill =
      parsed.data.skillId !== undefined
        ? await ctx.repository.findSkillByIdForUser(
            parsed.data.skillId,
            ctx.userId,
          )
        : await ctx.repository.findSkillBySlugForUser(
            parsed.data.slug!,
            ctx.userId,
          );
    if (
      !skill ||
      (parsed.data.slug !== undefined && skill.slug !== parsed.data.slug)
    ) {
      return {
        ok: false,
        code: 'SKILL_NOT_FOUND',
        message: `Skill not found: ${parsed.data.skillId ?? parsed.data.slug}`,
      };
    }
    const summary = formatSkillSummary(skill, includeContent);
    return {
      ok: true,
      code: 'SKILLS_LISTED',
      message: `Found skill "${skill.name}" (${skill.slug}).`,
      data: { skills: [summary], skill: summary },
    };
  }

  const skills = await ctx.repository.listSkillsByUserId(ctx.userId);
  return {
    ok: true,
    code: 'SKILLS_LISTED',
    message: `Found ${skills.length} skill(s).`,
    data: {
      skills: skills.map((skill) => formatSkillSummary(skill, includeContent)),
    },
  };
}

export async function handleCreateSkill(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = CreateSkillSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }

  const requestedMountBotIds =
    parsed.data.mountBotIds !== undefined
      ? Array.from(new Set(parsed.data.mountBotIds))
      : [ctx.currentBotId];

  if (requestedMountBotIds.length > 0) {
    const ownedBots = await ctx.repository.listBotsByUserId(ctx.userId);
    const ownedBotIds = new Set(ownedBots.map((b) => b.id));
    const missingBotIds = requestedMountBotIds.filter(
      (id) => !ownedBotIds.has(id),
    );
    if (missingBotIds.length > 0) {
      return {
        ok: false,
        code: 'BOT_NOT_FOUND',
        message: `Bot not found: ${missingBotIds.join(', ')}`,
      };
    }
  }

  const slug =
    parsed.data.slug ??
    (await deriveUniqueSkillSlug(parsed.data.name, ctx.userId, ctx));

  let created: SkillDto;
  try {
    created = await ctx.repository.createSkill({
      userId: ctx.userId,
      name: parsed.data.name,
      slug,
      description: parsed.data.description,
      content: parsed.data.content,
      mountBotIds: requestedMountBotIds,
    });
  } catch (err) {
    const mapped = mapSkillRepoError(err);
    if (mapped) return mapped;
    throw err;
  }

  for (const botId of created.mountedBotIds) {
    await ctx.onBotMutated?.(botId);
  }
  if (parsed.data.continueAfterApply === true) {
    ctx.onContinuationRequested?.();
  }

  const [skills, bots] = await Promise.all([
    ctx.repository.listSkillsByUserId(ctx.userId),
    created.mountedBotIds.length > 0
      ? ctx.repository.listBotsByUserId(ctx.userId)
      : Promise.resolve(null),
  ]);
  ctx.registry.broadcastToUser(ctx.userId, 'skills.updated', { skills });
  if (bots) {
    ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });
  }

  return {
    ok: true,
    code: 'SKILL_CREATED',
    message: `Created Skill "${created.name}" (${created.slug})${created.mountedBotIds.length > 0 ? ` and mounted it to ${created.mountedBotIds.length} Bot(s)` : ' (unmounted)'}.`,
    data: { skill: created },
  };
}

export async function handleUpdateSkill(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = UpdateSkillSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }

  let updated: SkillDto | null;
  try {
    updated = await ctx.repository.updateSkill(parsed.data.skillId, ctx.userId, {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.slug !== undefined ? { slug: parsed.data.slug } : {}),
      ...(parsed.data.description !== undefined
        ? { description: parsed.data.description }
        : {}),
      ...(parsed.data.content !== undefined
        ? { content: parsed.data.content }
        : {}),
    });
  } catch (err) {
    const mapped = mapSkillRepoError(err);
    if (mapped) return mapped;
    throw err;
  }

  if (!updated) {
    return {
      ok: false,
      code: 'SKILL_NOT_FOUND',
      message: `Skill not found: ${parsed.data.skillId}`,
    };
  }

  for (const botId of updated.mountedBotIds) {
    await ctx.onBotMutated?.(botId);
  }
  if (parsed.data.continueAfterApply === true) {
    ctx.onContinuationRequested?.();
  }

  const skills = await ctx.repository.listSkillsByUserId(ctx.userId);
  ctx.registry.broadcastToUser(ctx.userId, 'skills.updated', { skills });

  return {
    ok: true,
    code: 'SKILL_UPDATED',
    message: `Updated Skill "${updated.name}" (${updated.slug}).`,
    data: { skill: updated },
  };
}

export async function handleDeleteSkill(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = DeleteSkillSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const missingConfirm = parsed.error.issues.some((i) =>
      i.path.includes('userConfirmed'),
    );
    return {
      ok: false,
      code: missingConfirm ? 'USER_CONFIRMATION_REQUIRED' : 'VALIDATION_ERROR',
      message: missingConfirm
        ? 'delete_skill requires a valid skillId and userConfirmed: true after explicit verbal confirmation from the user.'
        : parsed.error.issues.map((i) => i.message).join('; '),
    };
  }

  const { deleted, affectedBotIds } = await ctx.repository.deleteSkill(
    parsed.data.skillId,
    ctx.userId,
  );
  if (!deleted) {
    return {
      ok: false,
      code: 'SKILL_NOT_FOUND',
      message: `Skill not found: ${parsed.data.skillId}`,
    };
  }

  for (const botId of affectedBotIds) {
    await ctx.onBotMutated?.(botId);
  }

  const [skills, bots] = await Promise.all([
    ctx.repository.listSkillsByUserId(ctx.userId),
    affectedBotIds.length > 0
      ? ctx.repository.listBotsByUserId(ctx.userId)
      : Promise.resolve(null),
  ]);
  ctx.registry.broadcastToUser(ctx.userId, 'skills.updated', { skills });
  if (bots) {
    ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });
  }

  return {
    ok: true,
    code: 'SKILL_DELETED',
    message: `Deleted Skill ${parsed.data.skillId} and unmounted it from ${affectedBotIds.length} Bot(s).`,
    data: { deleted: true, skillId: parsed.data.skillId, affectedBotIds },
  };
}

export async function handleSetBotSkills(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = SetBotSkillsSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }

  const targetBotId = parsed.data.botId ?? ctx.currentBotId;
  const targetBot = await ctx.repository.findBotByIdForUser(
    targetBotId,
    ctx.userId,
  );
  if (!targetBot) {
    return {
      ok: false,
      code: 'BOT_NOT_FOUND',
      message: `Bot not found: ${targetBotId}`,
    };
  }

  const uniqueSkillIds = Array.from(new Set(parsed.data.skillIds));
  if (uniqueSkillIds.length > 0) {
    const owned = await ctx.repository.listSkillsByIds(
      ctx.userId,
      uniqueSkillIds,
    );
    const ownedIds = new Set(owned.map((s) => s.id));
    const missing = uniqueSkillIds.filter((id) => !ownedIds.has(id));
    if (missing.length > 0) {
      return {
        ok: false,
        code: 'SKILL_NOT_FOUND',
        message: `Skill not found: ${missing.join(', ')}`,
      };
    }
  }

  let updated;
  try {
    updated = await ctx.repository.setBotSkills(
      targetBotId,
      ctx.userId,
      uniqueSkillIds,
    );
  } catch (err) {
    const mapped = mapSkillRepoError(err);
    if (mapped) return mapped;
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
  if (parsed.data.continueAfterApply === true) {
    ctx.onContinuationRequested?.();
  }

  const [bots, skills] = await Promise.all([
    ctx.repository.listBotsByUserId(ctx.userId),
    ctx.repository.listSkillsByUserId(ctx.userId),
  ]);
  ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });
  ctx.registry.broadcastToUser(ctx.userId, 'skills.updated', { skills });

  return {
    ok: true,
    code: 'BOT_SKILLS_UPDATED',
    message: `Updated mounted Skills for Bot "${updated.name}". Newly mounted Skills will be active starting on the next turn.`,
    data: { bot: updated },
  };
}

export async function handleSelfConfigSkillTool(
  name: SelfConfigSkillToolName,
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  switch (name) {
    case 'list_skills':
      return handleListSkills(rawArgs, ctx);
    case 'create_skill':
      return handleCreateSkill(rawArgs, ctx);
    case 'update_skill':
      return handleUpdateSkill(rawArgs, ctx);
    case 'delete_skill':
      return handleDeleteSkill(rawArgs, ctx);
    case 'set_bot_skills':
      return handleSetBotSkills(rawArgs, ctx);
  }
}

export function createSelfConfigSkillMcpTools(
  dispatcher: SelfConfigToolDispatcher,
  toMcpResult: (result: SelfConfigToolResult) => {
    content: Array<{ type: 'text'; text: string }>;
    isError: boolean;
  },
) {
  return [
    tool(
      'list_skills',
      'List all active reusable Skills owned by the current user (id, slug, name, description, mountedBotIds, updatedAt). Pass skillId or slug with includeContent: true to inspect full Markdown before editing or reviewing an unmounted Skill.',
      ListSkillsShape,
      async (args) =>
        toMcpResult(await dispatcher.invoke('list_skills', args)),
    ),
    tool(
      'create_skill',
      'Create a new reusable single-file Markdown workflow Skill owned by the current user (no API keys or secrets). Auto-generates a kebab-case slug from name if omitted. Defaults mountBotIds to [currentBotId]; pass mountBotIds: [] to create unmounted. Pass continueAfterApply: true to immediately continue a task using the newly mounted Skill.',
      CreateSkillShape,
      async (args) =>
        toMcpResult(await dispatcher.invoke('create_skill', args)),
    ),
    tool(
      'update_skill',
      'Update an existing user-owned Skill (name, slug, description, or Markdown content). Automatically refreshes SessionLeases for all mounted Bots. Never store API keys or secrets in Skill content.',
      UpdateSkillShape,
      async (args) =>
        toMcpResult(await dispatcher.invoke('update_skill', args)),
    ),
    tool(
      'delete_skill',
      'Soft-delete a user-owned Skill and unmount it from all Bots. IMPORTANT: You MUST ask the user for explicit verbal confirmation in conversation first before calling this tool with userConfirmed: true.',
      DeleteSkillShape,
      async (args) =>
        toMcpResult(await dispatcher.invoke('delete_skill', args)),
    ),
    tool(
      'set_bot_skills',
      `Replace the mounted Skills list for any owned Bot (optional botId defaults to the current Bot; max ${MAX_SKILLS_PER_BOT} Skills per Bot). Call list_skills first for exact skillIds. Pass continueAfterApply: true when the user asked to immediately perform a task with the newly mounted Skills.`,
      SetBotSkillsShape,
      async (args) =>
        toMcpResult(await dispatcher.invoke('set_bot_skills', args)),
    ),
  ];
}

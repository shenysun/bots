import { z } from 'zod';
import {
  McpConnectorApprovalModeSchema,
  McpConnectorAuthTypeSchema,
  McpConnectorTransportSchema,
  ModelTierSchema,
  RunBudgetMaxSpendUsdSchema,
  RunBudgetMaxStepsSchema,
  TargetPreferenceSchema,
} from './domain.js';
import {
  RoutineCronScheduleTriggerSchema,
  RoutineOnceScheduleTriggerSchema,
} from './routines.js';
import {
  EXECUTION_SECRET_DESCRIPTION_MAX_CHARS,
  ExecutionSecretNameSchema,
  ExecutionSecretTargetScopeSchema,
} from './secrets.js';
import {
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  SkillContentSchema,
  SkillSlugSchema,
} from './skills.js';

export const PORTABILITY_SCHEMA_VERSION = 1 as const;
export const PORTABILITY_MAX_BUNDLE_BYTES = 6 * 1024 * 1024;
export const PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS = 16_000;
export const PORTABILITY_MAX_ROUTINE_PROMPT_CHARS = 16_000;
export const PORTABILITY_MAX_GROUP_MEMBERS = 20;
export const PORTABILITY_MAX_ROUTINE_MENTIONS = 20;

export const PORTABLE_ENTITY_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const PortableEntityKeySchema = z
  .string()
  .trim()
  .regex(
    PORTABLE_ENTITY_KEY_PATTERN,
    'Entity key must be 1-64 lowercase letters, digits, hyphens, or underscores starting with an alphanumeric character',
  );

export const PortabilityScopeSchema = z.enum(['workspace', 'bot']);
export type PortabilityScope = z.infer<typeof PortabilityScopeSchema>;

export const PortableSkillSchema = z
  .object({
    slug: SkillSlugSchema,
    name: z.string().trim().min(1).max(SKILL_NAME_MAX_LENGTH),
    description: z.string().max(SKILL_DESCRIPTION_MAX_LENGTH).default(''),
    content: SkillContentSchema,
  })
  .strict();
export type PortableSkill = z.infer<typeof PortableSkillSchema>;

export const PortableConnectorDeclarationSchema = z
  .object({
    slug: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(100),
    transport: McpConnectorTransportSchema,
    authType: McpConnectorAuthTypeSchema,
    url: z.string().max(2048).default(''),
    approvalMode: McpConnectorApprovalModeSchema.optional(),
  })
  .strict();
export type PortableConnectorDeclaration = z.infer<
  typeof PortableConnectorDeclarationSchema
>;

export const PortableSecretDeclarationSchema = z
  .object({
    name: ExecutionSecretNameSchema,
    description: z
      .string()
      .max(EXECUTION_SECRET_DESCRIPTION_MAX_CHARS)
      .default(''),
    targetScope: ExecutionSecretTargetScopeSchema.default('both'),
  })
  .strict();
export type PortableSecretDeclaration = z.infer<
  typeof PortableSecretDeclarationSchema
>;

export const PortableBotSchema = z
  .object({
    key: PortableEntityKeySchema,
    name: z.string().trim().min(1).max(100),
    description: z.string().max(500).default(''),
    avatar: z.string().trim().min(1).max(64),
    systemPrompt: z.string().max(PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS),
    isDefault: z.boolean().default(false),
    executionEnabled: z.boolean().default(false),
    webSearchEnabled: z.boolean().default(false),
    targetPreference: TargetPreferenceSchema.default('auto'),
    modelTier: ModelTierSchema.nullable().optional(),
    maxSteps: RunBudgetMaxStepsSchema.nullable().optional(),
    maxSpendUsd: RunBudgetMaxSpendUsdSchema.nullable().optional(),
    skillSlugs: z.array(SkillSlugSchema).max(MAX_SKILLS_PER_BOT).default([]),
    connectorSlugs: z.array(z.string().trim().min(1).max(64)).default([]),
    secretNames: z.array(ExecutionSecretNameSchema).default([]),
  })
  .strict();
export type PortableBot = z.infer<typeof PortableBotSchema>;

export const PortableGroupSchema = z
  .object({
    key: PortableEntityKeySchema,
    name: z.string().trim().min(1).max(100),
    description: z.string().max(500).default(''),
    memberBots: z
      .array(PortableEntityKeySchema)
      .min(1)
      .max(PORTABILITY_MAX_GROUP_MEMBERS),
  })
  .strict();
export type PortableGroup = z.infer<typeof PortableGroupSchema>;

export const PortableRoutineWebhookTriggerSchema = z
  .object({
    kind: z.literal('webhook'),
  })
  .strict();
export type PortableRoutineWebhookTrigger = z.infer<
  typeof PortableRoutineWebhookTriggerSchema
>;

export const PortableRoutineTriggerSchema = z.union([
  RoutineCronScheduleTriggerSchema.strict(),
  RoutineOnceScheduleTriggerSchema.strict(),
  PortableRoutineWebhookTriggerSchema,
]);
export type PortableRoutineTrigger = z.infer<
  typeof PortableRoutineTriggerSchema
>;

export const PortableRoutineTargetSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('bot'),
      key: PortableEntityKeySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('group'),
      key: PortableEntityKeySchema,
      mentionBotKeys: z
        .array(PortableEntityKeySchema)
        .max(PORTABILITY_MAX_ROUTINE_MENTIONS)
        .optional(),
    })
    .strict(),
]);
export type PortableRoutineTarget = z.infer<typeof PortableRoutineTargetSchema>;

export const PortableRoutineSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    prompt: z.string().trim().min(1).max(PORTABILITY_MAX_ROUTINE_PROMPT_CHARS),
    target: PortableRoutineTargetSchema,
    trigger: PortableRoutineTriggerSchema,
    modelTier: ModelTierSchema.nullable().optional(),
    maxSteps: RunBudgetMaxStepsSchema.nullable().optional(),
    maxSpendUsd: RunBudgetMaxSpendUsdSchema.nullable().optional(),
  })
  .strict();
export type PortableRoutine = z.infer<typeof PortableRoutineSchema>;

function addUniqueCheck(
  items: readonly string[],
  ctx: z.RefinementCtx,
  basePath: (string | number)[],
  label: string,
): Set<string> {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const val = items[i]!;
    if (seen.has(val)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...basePath, i],
        message: `Duplicate ${label}: "${val}"`,
      });
    } else {
      seen.add(val);
    }
  }
  return seen;
}

export const PortableBundleV1Schema = z
  .object({
    schemaVersion: z.literal(PORTABILITY_SCHEMA_VERSION),
    scope: PortabilityScopeSchema,
    bots: z.array(PortableBotSchema),
    skills: z.array(PortableSkillSchema).max(MAX_SKILLS_PER_USER).default([]),
    groups: z.array(PortableGroupSchema).default([]),
    routines: z.array(PortableRoutineSchema).default([]),
    connectors: z.array(PortableConnectorDeclarationSchema).default([]),
    secrets: z.array(PortableSecretDeclarationSchema).default([]),
  })
  .strict()
  .superRefine((bundle, ctx) => {
    if (bundle.scope === 'bot') {
      if (bundle.bots.length !== 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['bots'],
          message: 'Single-bot bundle must contain exactly 1 bot',
        });
      }
      if (bundle.groups.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['groups'],
          message: 'Single-bot bundle must not contain groups',
        });
      }
    }

    const botKeys = addUniqueCheck(
      bundle.bots.map((b) => b.key),
      ctx,
      ['bots'],
      'bot key',
    );
    const skillSlugs = addUniqueCheck(
      bundle.skills.map((s) => s.slug),
      ctx,
      ['skills'],
      'skill slug',
    );
    const groupKeys = addUniqueCheck(
      bundle.groups.map((g) => g.key),
      ctx,
      ['groups'],
      'group key',
    );
    const connectorSlugs = addUniqueCheck(
      bundle.connectors.map((c) => c.slug),
      ctx,
      ['connectors'],
      'connector slug',
    );
    const secretNames = addUniqueCheck(
      bundle.secrets.map((s) => s.name),
      ctx,
      ['secrets'],
      'secret name',
    );

    let defaultCount = 0;
    bundle.bots.forEach((bot, bi) => {
      if (bot.isDefault) {
        defaultCount += 1;
        if (defaultCount > 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['bots', bi, 'isDefault'],
            message: 'Bundle cannot contain more than one default bot',
          });
        }
      }
      addUniqueCheck(
        bot.skillSlugs,
        ctx,
        ['bots', bi, 'skillSlugs'],
        'skill slug',
      );
      bot.skillSlugs.forEach((slug, si) => {
        if (!skillSlugs.has(slug)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['bots', bi, 'skillSlugs', si],
            message: `Unknown skill slug "${slug}" referenced by bot "${bot.key}"`,
          });
        }
      });
      addUniqueCheck(
        bot.connectorSlugs,
        ctx,
        ['bots', bi, 'connectorSlugs'],
        'connector slug',
      );
      bot.connectorSlugs.forEach((slug, ci) => {
        if (!connectorSlugs.has(slug)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['bots', bi, 'connectorSlugs', ci],
            message: `Unknown connector slug "${slug}" referenced by bot "${bot.key}"`,
          });
        }
      });
      addUniqueCheck(
        bot.secretNames,
        ctx,
        ['bots', bi, 'secretNames'],
        'secret name',
      );
      bot.secretNames.forEach((name, si) => {
        if (!secretNames.has(name)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['bots', bi, 'secretNames', si],
            message: `Unknown secret name "${name}" referenced by bot "${bot.key}"`,
          });
        }
      });
    });

    const groupMembersByKey = new Map<string, Set<string>>();
    bundle.groups.forEach((group, gi) => {
      const members = addUniqueCheck(
        group.memberBots,
        ctx,
        ['groups', gi, 'memberBots'],
        'group member bot key',
      );
      groupMembersByKey.set(group.key, members);
      group.memberBots.forEach((memberKey, mi) => {
        if (!botKeys.has(memberKey)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['groups', gi, 'memberBots', mi],
            message: `Unknown bot key "${memberKey}" in group "${group.key}"`,
          });
        }
      });
    });

    bundle.routines.forEach((routine, ri) => {
      if (routine.target.type === 'bot') {
        if (!botKeys.has(routine.target.key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['routines', ri, 'target', 'key'],
            message: `Unknown bot target key "${routine.target.key}" in routine "${routine.name}"`,
          });
        }
      } else {
        if (!groupKeys.has(routine.target.key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['routines', ri, 'target', 'key'],
            message: `Unknown group target key "${routine.target.key}" in routine "${routine.name}"`,
          });
        }
        const mentions = routine.target.mentionBotKeys ?? [];
        addUniqueCheck(
          mentions,
          ctx,
          ['routines', ri, 'target', 'mentionBotKeys'],
          'mention bot key',
        );
        const groupMembers = groupMembersByKey.get(routine.target.key);
        mentions.forEach((botKey, mi) => {
          if (!botKeys.has(botKey)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['routines', ri, 'target', 'mentionBotKeys', mi],
              message: `Unknown mention bot key "${botKey}" in routine "${routine.name}"`,
            });
          } else if (groupMembers && !groupMembers.has(botKey)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['routines', ri, 'target', 'mentionBotKeys', mi],
              message: `Mentioned bot "${botKey}" is not a member of group "${routine.target.key}"`,
            });
          }
        });
      }
    });
  });

export type PortableBundleV1 = z.infer<typeof PortableBundleV1Schema>;

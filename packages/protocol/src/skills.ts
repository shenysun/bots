import { z } from 'zod';

export const SKILL_NAME_MAX_LENGTH = 100;
export const SKILL_SLUG_MAX_LENGTH = 63;
export const SKILL_DESCRIPTION_MAX_LENGTH = 500;
export const SKILL_CONTENT_MAX_BYTES = 32_768;
export const SKILL_FOCUS_HINT_MAX_LENGTH = 500;
export const SKILL_MOUNT_BOT_IDS_MAX = 50;
export const MAX_SKILLS_PER_USER = 100;
export const MAX_SKILLS_PER_BOT = 20;

export const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

const utf8Encoder = new TextEncoder();

export function getUtf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export const SkillSlugSchema = z
  .string()
  .trim()
  .regex(
    SKILL_SLUG_PATTERN,
    'Skill slug must be 1-63 lowercase letters, digits, or hyphens starting with an alphanumeric character',
  );

export const SkillContentSchema = z
  .string()
  .refine((value) => value.trim().length > 0, {
    message: 'Skill content must not be empty',
  })
  .refine((value) => getUtf8ByteLength(value) <= SKILL_CONTENT_MAX_BYTES, {
    message: `Skill content must not exceed ${SKILL_CONTENT_MAX_BYTES} bytes (UTF-8)`,
  });

export const SkillDtoSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(SKILL_NAME_MAX_LENGTH),
  slug: SkillSlugSchema,
  description: z.string().max(SKILL_DESCRIPTION_MAX_LENGTH),
  content: SkillContentSchema,
  mountedBotIds: z.array(z.string().min(1)),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SkillDto = z.infer<typeof SkillDtoSchema>;

export const SkillsListParamsSchema = z.object({}).optional();

export const SkillsListResultSchema = z.object({
  skills: z.array(SkillDtoSchema),
});

export const SkillsDeleteParamsSchema = z.object({
  skillId: z.string().trim().min(1),
});

export const SkillsDeleteResultSchema = z.object({
  deleted: z.literal(true),
  skillId: z.string().min(1),
});

export const SkillsUpdatedPayloadSchema = z.object({
  skills: z.array(SkillDtoSchema),
});

export const SkillSafetyKindSchema = z.enum([
  'private_key',
  'api_key',
  'bearer_token',
  'url_credentials',
  'credential_assignment',
  'email',
  'phone',
  'private_url',
]);

export type SkillSafetyKind = z.infer<typeof SkillSafetyKindSchema>;

export const SkillSafetyTargetSchema = z.enum([
  'transcript',
  'name',
  'description',
  'content',
]);

export type SkillSafetyTarget = z.infer<typeof SkillSafetyTargetSchema>;

export const SkillSafetyFindingSchema = z.object({
  kind: SkillSafetyKindSchema,
  target: SkillSafetyTargetSchema,
  count: z.number().int().positive(),
  hint: z.string().trim().min(1).max(200),
});

export type SkillSafetyFinding = z.infer<typeof SkillSafetyFindingSchema>;

export const SkillSecretBlockedDetailsSchema = z.object({
  findings: z.array(SkillSafetyFindingSchema).min(1),
});

export type SkillSecretBlockedDetails = z.infer<
  typeof SkillSecretBlockedDetailsSchema
>;

export const SkillDraftDtoSchema = z.object({
  name: z.string().trim().min(1).max(SKILL_NAME_MAX_LENGTH),
  slug: SkillSlugSchema,
  description: z.string().max(SKILL_DESCRIPTION_MAX_LENGTH),
  content: SkillContentSchema,
});

export type SkillDraftDto = z.infer<typeof SkillDraftDtoSchema>;

export const SkillsDraftFromSessionParamsSchema = z.object({
  sessionId: z.string().trim().min(1),
  focusHint: z.string().trim().max(SKILL_FOCUS_HINT_MAX_LENGTH).optional(),
});

export type SkillsDraftFromSessionParams = z.infer<
  typeof SkillsDraftFromSessionParamsSchema
>;

export const SkillsDraftFromSessionResultSchema = z.object({
  draft: SkillDraftDtoSchema,
  redactions: z.array(SkillSafetyFindingSchema),
  warnings: z.array(SkillSafetyFindingSchema),
  sourceMessageCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

export type SkillsDraftFromSessionResult = z.infer<
  typeof SkillsDraftFromSessionResultSchema
>;

export const SkillsCreateParamsSchema = z.object({
  name: z.string().trim().min(1).max(SKILL_NAME_MAX_LENGTH),
  slug: SkillSlugSchema.optional(),
  description: z.string().max(SKILL_DESCRIPTION_MAX_LENGTH),
  content: SkillContentSchema,
  mountBotIds: z
    .array(z.string().trim().min(1))
    .max(SKILL_MOUNT_BOT_IDS_MAX)
    .optional(),
});

export type SkillsCreateParams = z.infer<typeof SkillsCreateParamsSchema>;

export const SkillsCreateResultSchema = z.object({
  skill: SkillDtoSchema,
});

export type SkillsCreateResult = z.infer<typeof SkillsCreateResultSchema>;

export interface SkillsWsMethodMap {
  'skills.list': {
    params: Record<string, never>;
    result: z.infer<typeof SkillsListResultSchema>;
  };
  'skills.delete': {
    params: z.infer<typeof SkillsDeleteParamsSchema>;
    result: z.infer<typeof SkillsDeleteResultSchema>;
  };
  'skills.draftFromSession': {
    params: z.infer<typeof SkillsDraftFromSessionParamsSchema>;
    result: z.infer<typeof SkillsDraftFromSessionResultSchema>;
  };
  'skills.create': {
    params: z.infer<typeof SkillsCreateParamsSchema>;
    result: z.infer<typeof SkillsCreateResultSchema>;
  };
}

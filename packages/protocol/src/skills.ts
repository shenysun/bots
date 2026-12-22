import { z } from 'zod';

export const SKILL_NAME_MAX_LENGTH = 100;
export const SKILL_SLUG_MAX_LENGTH = 63;
export const SKILL_DESCRIPTION_MAX_LENGTH = 500;
export const SKILL_CONTENT_MAX_BYTES = 32_768;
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

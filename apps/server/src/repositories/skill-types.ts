import {
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  SkillContentSchema,
  SkillDtoSchema,
  SkillSlugSchema,
  type BotDto,
  type SkillDto,
} from '@bots/protocol';
import type { ZodType } from 'zod';

export class DuplicateSkillSlugError extends Error {
  constructor(slug: string) {
    super(`Skill slug already exists: ${slug}`);
    this.name = 'DuplicateSkillSlugError';
  }
}

export class SkillValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillValidationError';
  }
}

export class SkillLimitExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillLimitExceededError';
  }
}

export interface CreateSkillInput {
  userId: string;
  name: string;
  slug: string;
  description: string;
  content: string;
  mountBotIds?: readonly string[];
}

export interface UpdateSkillPatch {
  name?: string;
  slug?: string;
  description?: string;
  content?: string;
}

export interface DeleteSkillResult {
  deleted: boolean;
  affectedBotIds: string[];
}

export interface SkillStore {
  listSkillsByUserId(userId: string): Promise<SkillDto[]>;
  listSkillsByIds(
    userId: string,
    skillIds: readonly string[],
  ): Promise<SkillDto[]>;
  findSkillByIdForUser(
    skillId: string,
    userId: string,
  ): Promise<SkillDto | null>;
  findSkillBySlugForUser(
    slug: string,
    userId: string,
  ): Promise<SkillDto | null>;
  createSkill(input: CreateSkillInput): Promise<SkillDto>;
  updateSkill(
    skillId: string,
    userId: string,
    patch: UpdateSkillPatch,
  ): Promise<SkillDto | null>;
  deleteSkill(skillId: string, userId: string): Promise<DeleteSkillResult>;
  setBotSkills(
    botId: string,
    userId: string,
    skillIds: readonly string[],
  ): Promise<BotDto | null>;
}

export interface NormalizedSkillFields {
  name: string;
  slug: string;
  description: string;
  content: string;
}

function parseSkillField<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new SkillValidationError(
      result.error.issues.map((issue) => issue.message).join('; '),
    );
  }
  return result.data;
}

function parseSkillDescription(raw: string): string {
  return parseSkillField(
    SkillDtoSchema.shape.description,
    typeof raw === 'string' ? raw.trim() : raw,
  );
}

export function validateCreateSkillFields(
  input: Pick<CreateSkillInput, 'name' | 'slug' | 'description' | 'content'>,
): NormalizedSkillFields {
  return {
    name: parseSkillField(SkillDtoSchema.shape.name, input.name),
    slug: parseSkillField(SkillSlugSchema, input.slug),
    description: parseSkillDescription(input.description),
    content: parseSkillField(SkillContentSchema, input.content),
  };
}

export function validateUpdateSkillPatch(
  patch: UpdateSkillPatch,
): Partial<NormalizedSkillFields> {
  return {
    ...(patch.name !== undefined
      ? { name: parseSkillField(SkillDtoSchema.shape.name, patch.name) }
      : {}),
    ...(patch.slug !== undefined
      ? { slug: parseSkillField(SkillSlugSchema, patch.slug) }
      : {}),
    ...(patch.description !== undefined
      ? { description: parseSkillDescription(patch.description) }
      : {}),
    ...(patch.content !== undefined
      ? { content: parseSkillField(SkillContentSchema, patch.content) }
      : {}),
  };
}

export function assertSkillUserLimit(activeCount: number): void {
  if (activeCount >= MAX_SKILLS_PER_USER) {
    throw new SkillLimitExceededError(
      `Maximum active skills per user (${MAX_SKILLS_PER_USER}) reached`,
    );
  }
}

export function assertBotSkillLimit(count: number): void {
  if (count > MAX_SKILLS_PER_BOT) {
    throw new SkillLimitExceededError(
      `Maximum mounted skills per Bot (${MAX_SKILLS_PER_BOT}) exceeded`,
    );
  }
}

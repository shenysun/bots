import {
  getUtf8ByteLength,
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  SKILL_CONTENT_MAX_BYTES,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  SKILL_SLUG_PATTERN,
  type BotDto,
  type SkillDto,
} from '@bots/protocol';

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

function validateName(raw: string): string {
  const name = raw.trim();
  if (name.length === 0 || name.length > SKILL_NAME_MAX_LENGTH) {
    throw new SkillValidationError(
      `Skill name must be between 1 and ${SKILL_NAME_MAX_LENGTH} characters`,
    );
  }
  return name;
}

function validateSlug(raw: string): string {
  const slug = raw.trim();
  if (!SKILL_SLUG_PATTERN.test(slug)) {
    throw new SkillValidationError(
      `Invalid skill slug "${slug}": must match ${SKILL_SLUG_PATTERN.source}`,
    );
  }
  return slug;
}

function validateDescription(raw: string): string {
  const description = raw.trim();
  if (description.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    throw new SkillValidationError(
      `Skill description must not exceed ${SKILL_DESCRIPTION_MAX_LENGTH} characters`,
    );
  }
  return description;
}

function validateContent(raw: string): string {
  if (raw.trim().length === 0) {
    throw new SkillValidationError('Skill content must not be empty');
  }
  const byteLength = getUtf8ByteLength(raw);
  if (byteLength > SKILL_CONTENT_MAX_BYTES) {
    throw new SkillValidationError(
      `Skill content (${byteLength} bytes) exceeds ${SKILL_CONTENT_MAX_BYTES} byte limit`,
    );
  }
  return raw;
}

export function validateCreateSkillFields(
  input: Pick<CreateSkillInput, 'name' | 'slug' | 'description' | 'content'>,
): NormalizedSkillFields {
  return {
    name: validateName(input.name),
    slug: validateSlug(input.slug),
    description: validateDescription(input.description),
    content: validateContent(input.content),
  };
}

export function validateUpdateSkillPatch(
  patch: UpdateSkillPatch,
): Partial<NormalizedSkillFields> {
  return {
    ...(patch.name !== undefined ? { name: validateName(patch.name) } : {}),
    ...(patch.slug !== undefined ? { slug: validateSlug(patch.slug) } : {}),
    ...(patch.description !== undefined
      ? { description: validateDescription(patch.description) }
      : {}),
    ...(patch.content !== undefined
      ? { content: validateContent(patch.content) }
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

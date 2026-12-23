import { randomUUID } from 'node:crypto';
import type { SkillDto } from '@bots/protocol';
import {
  assertBotSkillLimit,
  assertSkillUserLimit,
  DuplicateSkillSlugError,
  validateCreateSkillFields,
  validateUpdateSkillPatch,
  type CreateSkillInput,
  type DeleteSkillResult,
  type UpdateSkillPatch,
} from './skill-types.js';

interface StoredSkill {
  id: string;
  userId: string;
  name: string;
  slug: string;
  description: string;
  content: string;
  deletedAt: Date | null;
  createdAt: string;
  updatedAt: string;
}

export class InMemorySkillStore {
  private readonly skillsById = new Map<string, StoredSkill>();
  private readonly botSkillIds = new Map<string, string[]>();

  constructor(
    private readonly isActiveBotForUser: (botId: string, userId: string) => boolean,
  ) {}

  listByUserId(userId: string): SkillDto[] {
    const result: SkillDto[] = [];
    for (const item of this.skillsById.values()) {
      if (item.userId === userId && item.deletedAt === null) {
        result.push(this.toDto(item));
      }
    }
    return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  listByIds(userId: string, skillIds: readonly string[]): SkillDto[] {
    if (skillIds.length === 0) {
      return [];
    }
    const wanted = new Set(skillIds);
    const result: SkillDto[] = [];
    for (const item of this.skillsById.values()) {
      if (
        item.userId === userId &&
        item.deletedAt === null &&
        wanted.has(item.id)
      ) {
        result.push(this.toDto(item));
      }
    }
    return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  findByIdForUser(skillId: string, userId: string): SkillDto | null {
    const item = this.skillsById.get(skillId);
    if (!item || item.userId !== userId || item.deletedAt !== null) {
      return null;
    }
    return this.toDto(item);
  }

  findBySlugForUser(slug: string, userId: string): SkillDto | null {
    const normalized = slug.trim();
    for (const item of this.skillsById.values()) {
      if (
        item.userId === userId &&
        item.deletedAt === null &&
        item.slug === normalized
      ) {
        return this.toDto(item);
      }
    }
    return null;
  }

  create(input: CreateSkillInput): SkillDto {
    const validated = validateCreateSkillFields(input);

    let activeCount = 0;
    for (const existing of this.skillsById.values()) {
      if (existing.userId === input.userId && existing.deletedAt === null) {
        activeCount += 1;
        if (existing.slug === validated.slug) {
          throw new DuplicateSkillSlugError(validated.slug);
        }
      }
    }
    assertSkillUserLimit(activeCount);

    const mountBotIds = Array.from(new Set(input.mountBotIds ?? [])).filter(
      (botId) => this.isActiveBotForUser(botId, input.userId),
    );
    for (const botId of mountBotIds) {
      const current = this.botSkillIds.get(botId) ?? [];
      assertBotSkillLimit(current.length + 1);
    }

    const nowIso = new Date().toISOString();
    const stored: StoredSkill = {
      id: randomUUID(),
      userId: input.userId,
      name: validated.name,
      slug: validated.slug,
      description: validated.description,
      content: validated.content,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.skillsById.set(stored.id, stored);

    for (const botId of mountBotIds) {
      const current = this.botSkillIds.get(botId) ?? [];
      this.botSkillIds.set(botId, [...current, stored.id]);
    }

    return this.toDto(stored);
  }

  update(
    skillId: string,
    userId: string,
    patch: UpdateSkillPatch,
  ): SkillDto | null {
    const validated = validateUpdateSkillPatch(patch);
    const existing = this.skillsById.get(skillId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }

    if (validated.slug !== undefined && validated.slug !== existing.slug) {
      for (const other of this.skillsById.values()) {
        if (
          other.id !== skillId &&
          other.userId === userId &&
          other.deletedAt === null &&
          other.slug === validated.slug
        ) {
          throw new DuplicateSkillSlugError(validated.slug);
        }
      }
    }

    const prevMs = Date.parse(existing.updatedAt);
    const nextMs = Number.isNaN(prevMs) ? Date.now() : Math.max(Date.now(), prevMs + 1);
    const updated: StoredSkill = {
      ...existing,
      ...(validated.name !== undefined ? { name: validated.name } : {}),
      ...(validated.slug !== undefined ? { slug: validated.slug } : {}),
      ...(validated.description !== undefined
        ? { description: validated.description }
        : {}),
      ...(validated.content !== undefined ? { content: validated.content } : {}),
      updatedAt: new Date(nextMs).toISOString(),
    };
    this.skillsById.set(skillId, updated);
    return this.toDto(updated);
  }

  delete(skillId: string, userId: string): DeleteSkillResult {
    const existing = this.skillsById.get(skillId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return { deleted: false, affectedBotIds: [] };
    }

    const affectedBotIds: string[] = [];
    for (const [botId, ids] of this.botSkillIds.entries()) {
      if (ids.includes(skillId)) {
        if (this.isActiveBotForUser(botId, userId)) {
          affectedBotIds.push(botId);
        }
        this.botSkillIds.set(
          botId,
          ids.filter((id) => id !== skillId),
        );
      }
    }

    this.skillsById.set(skillId, {
      ...existing,
      deletedAt: new Date(),
      updatedAt: new Date().toISOString(),
    });
    return { deleted: true, affectedBotIds };
  }

  getBotSkillIds(botId: string): string[] {
    return [...(this.botSkillIds.get(botId) ?? [])];
  }

  setBotSkillIds(
    botId: string,
    userId: string,
    skillIds: readonly string[],
  ): string[] {
    const validIds: string[] = [];
    const seen = new Set<string>();
    for (const id of skillIds) {
      if (seen.has(id)) continue;
      const item = this.skillsById.get(id);
      if (item && item.userId === userId && item.deletedAt === null) {
        seen.add(id);
        validIds.push(id);
      }
    }
    assertBotSkillLimit(validIds.length);
    this.botSkillIds.set(botId, validIds);
    return [...validIds];
  }

  clearBotSkills(botId: string): void {
    this.botSkillIds.delete(botId);
  }

  private getMountedBotIds(skillId: string, userId: string): string[] {
    const mounted: string[] = [];
    for (const [botId, ids] of this.botSkillIds.entries()) {
      if (ids.includes(skillId) && this.isActiveBotForUser(botId, userId)) {
        mounted.push(botId);
      }
    }
    return mounted;
  }

  private toDto(stored: StoredSkill): SkillDto {
    return {
      id: stored.id,
      name: stored.name,
      slug: stored.slug,
      description: stored.description,
      content: stored.content,
      mountedBotIds: this.getMountedBotIds(stored.id, stored.userId),
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    };
  }
}

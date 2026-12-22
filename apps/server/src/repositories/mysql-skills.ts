import { randomUUID } from 'node:crypto';
import type { SkillDto } from '@bots/protocol';
import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { botsBotSkills, botsBots, botsSkills, botsUsers } from '../db/schema.js';
import { toSkillDto } from './mappers.js';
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

type QueryDb = Pick<MySql2Database, 'select'>;

export class MysqlSkillStore {
  constructor(private readonly db: MySql2Database) {}

  async listByUserId(userId: string): Promise<SkillDto[]> {
    const rows = await this.db
      .select()
      .from(botsSkills)
      .where(and(eq(botsSkills.userId, userId), isNull(botsSkills.deletedAt)))
      .orderBy(asc(botsSkills.createdAt));
    const mountedMap = await this.loadMountedBotIdsMap(
      this.db,
      userId,
      rows.map((r) => r.id),
    );
    return rows.map((r) => toSkillDto(r, mountedMap.get(r.id) ?? []));
  }

  async listByIds(
    userId: string,
    skillIds: readonly string[],
  ): Promise<SkillDto[]> {
    if (skillIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .select()
      .from(botsSkills)
      .where(
        and(
          eq(botsSkills.userId, userId),
          isNull(botsSkills.deletedAt),
          inArray(botsSkills.id, [...skillIds]),
        ),
      )
      .orderBy(asc(botsSkills.createdAt));
    const mountedMap = await this.loadMountedBotIdsMap(
      this.db,
      userId,
      rows.map((r) => r.id),
    );
    return rows.map((r) => toSkillDto(r, mountedMap.get(r.id) ?? []));
  }

  async findByIdForUser(
    skillId: string,
    userId: string,
  ): Promise<SkillDto | null> {
    const rows = await this.db
      .select()
      .from(botsSkills)
      .where(
        and(
          eq(botsSkills.id, skillId),
          eq(botsSkills.userId, userId),
          isNull(botsSkills.deletedAt),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const mountedMap = await this.loadMountedBotIdsMap(this.db, userId, [row.id]);
    return toSkillDto(row, mountedMap.get(row.id) ?? []);
  }

  async findBySlugForUser(
    slug: string,
    userId: string,
  ): Promise<SkillDto | null> {
    const rows = await this.db
      .select()
      .from(botsSkills)
      .where(
        and(
          eq(botsSkills.userId, userId),
          eq(botsSkills.slug, slug.trim()),
          isNull(botsSkills.deletedAt),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const mountedMap = await this.loadMountedBotIdsMap(this.db, userId, [row.id]);
    return toSkillDto(row, mountedMap.get(row.id) ?? []);
  }

  async create(input: CreateSkillInput): Promise<SkillDto> {
    const validated = validateCreateSkillFields(input);

    return this.db.transaction(async (tx) => {
      await this.lockUserRow(tx, input.userId);

      const activeRows = await tx
        .select({ id: botsSkills.id, slug: botsSkills.slug })
        .from(botsSkills)
        .where(
          and(eq(botsSkills.userId, input.userId), isNull(botsSkills.deletedAt)),
        );

      if (activeRows.some((r) => r.slug === validated.slug)) {
        throw new DuplicateSkillSlugError(validated.slug);
      }
      assertSkillUserLimit(activeRows.length);

      const requestedBotIds = Array.from(new Set(input.mountBotIds ?? []));
      let validBotIds: string[] = [];
      if (requestedBotIds.length > 0) {
        const ownedBots = await tx
          .select({ id: botsBots.id })
          .from(botsBots)
          .where(
            and(
              eq(botsBots.userId, input.userId),
              isNull(botsBots.deletedAt),
              inArray(botsBots.id, requestedBotIds),
            ),
          )
          .orderBy(asc(botsBots.id))
          .for('update');
        const ownedSet = new Set(ownedBots.map((b) => b.id));
        validBotIds = requestedBotIds.filter((id) => ownedSet.has(id));

        if (validBotIds.length > 0) {
          const existingMounts = await tx
            .select({ botId: botsBotSkills.botId })
            .from(botsBotSkills)
            .where(inArray(botsBotSkills.botId, validBotIds));
          const countByBot = new Map<string, number>();
          for (const m of existingMounts) {
            countByBot.set(m.botId, (countByBot.get(m.botId) ?? 0) + 1);
          }
          for (const botId of validBotIds) {
            assertBotSkillLimit((countByBot.get(botId) ?? 0) + 1);
          }
        }
      }

      const now = new Date();
      const row = {
        id: randomUUID(),
        userId: input.userId,
        name: validated.name,
        slug: validated.slug,
        description: validated.description,
        content: validated.content,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      await tx.insert(botsSkills).values(row);

      if (validBotIds.length > 0) {
        await tx.insert(botsBotSkills).values(
          validBotIds.map((botId) => ({
            botId,
            skillId: row.id,
            createdAt: now,
          })),
        );
      }

      return toSkillDto(row, validBotIds);
    });
  }

  async update(
    skillId: string,
    userId: string,
    patch: UpdateSkillPatch,
  ): Promise<SkillDto | null> {
    const validated = validateUpdateSkillPatch(patch);

    return this.db.transaction(async (tx) => {
      await this.lockUserRow(tx, userId);

      const rows = await tx
        .select()
        .from(botsSkills)
        .where(
          and(
            eq(botsSkills.id, skillId),
            eq(botsSkills.userId, userId),
            isNull(botsSkills.deletedAt),
          ),
        )
        .limit(1);
      const existing = rows[0];
      if (!existing) {
        return null;
      }

      if (validated.slug !== undefined && validated.slug !== existing.slug) {
        const dup = await tx
          .select({ id: botsSkills.id })
          .from(botsSkills)
          .where(
            and(
              eq(botsSkills.userId, userId),
              eq(botsSkills.slug, validated.slug),
              isNull(botsSkills.deletedAt),
              ne(botsSkills.id, skillId),
            ),
          )
          .limit(1);
        if (dup.length > 0) {
          throw new DuplicateSkillSlugError(validated.slug);
        }
      }

      const now = new Date(
        Math.max(Date.now(), existing.updatedAt.getTime() + 1),
      );
      const nextValues = {
        ...(validated.name !== undefined ? { name: validated.name } : {}),
        ...(validated.slug !== undefined ? { slug: validated.slug } : {}),
        ...(validated.description !== undefined
          ? { description: validated.description }
          : {}),
        ...(validated.content !== undefined
          ? { content: validated.content }
          : {}),
        updatedAt: now,
      };
      await tx
        .update(botsSkills)
        .set(nextValues)
        .where(eq(botsSkills.id, skillId));

      const mountedMap = await this.loadMountedBotIdsMap(tx, userId, [skillId]);
      return toSkillDto(
        { ...existing, ...nextValues },
        mountedMap.get(skillId) ?? [],
      );
    });
  }

  async delete(skillId: string, userId: string): Promise<DeleteSkillResult> {
    return this.db.transaction(async (tx) => {
      await this.lockUserRow(tx, userId);

      const rows = await tx
        .select({ id: botsSkills.id })
        .from(botsSkills)
        .where(
          and(
            eq(botsSkills.id, skillId),
            eq(botsSkills.userId, userId),
            isNull(botsSkills.deletedAt),
          ),
        )
        .limit(1);
      if (!rows[0]) {
        return { deleted: false, affectedBotIds: [] };
      }

      const mountedRows = await tx
        .select({ botId: botsBotSkills.botId })
        .from(botsBotSkills)
        .innerJoin(botsBots, eq(botsBotSkills.botId, botsBots.id))
        .where(
          and(
            eq(botsBotSkills.skillId, skillId),
            eq(botsBots.userId, userId),
            isNull(botsBots.deletedAt),
          ),
        );
      const affectedBotIds = Array.from(new Set(mountedRows.map((r) => r.botId)));

      const now = new Date();
      await tx
        .update(botsSkills)
        .set({ deletedAt: now, updatedAt: now })
        .where(eq(botsSkills.id, skillId));
      await tx
        .delete(botsBotSkills)
        .where(eq(botsBotSkills.skillId, skillId));

      return { deleted: true, affectedBotIds };
    });
  }

  async loadBotSkillIdsMap(
    botIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (botIds.length === 0) {
      return map;
    }
    const rows = await this.db
      .select({
        botId: botsBotSkills.botId,
        skillId: botsBotSkills.skillId,
      })
      .from(botsBotSkills)
      .where(inArray(botsBotSkills.botId, [...botIds]));

    for (const row of rows) {
      const list = map.get(row.botId) ?? [];
      list.push(row.skillId);
      map.set(row.botId, list);
    }
    return map;
  }

  async setBotSkills(
    botId: string,
    userId: string,
    skillIds: readonly string[],
  ): Promise<typeof botsBots.$inferSelect | null> {
    return this.db.transaction(async (tx) => {
      await this.lockUserRow(tx, userId);

      const botRows = await tx
        .select()
        .from(botsBots)
        .where(
          and(
            eq(botsBots.id, botId),
            eq(botsBots.userId, userId),
            isNull(botsBots.deletedAt),
          ),
        )
        .for('update')
        .limit(1);
      const bot = botRows[0];
      if (!bot) {
        return null;
      }

      const deduped = Array.from(new Set(skillIds));
      let validIds: string[] = [];
      if (deduped.length > 0) {
        const owned = await tx
          .select({ id: botsSkills.id })
          .from(botsSkills)
          .where(
            and(
              eq(botsSkills.userId, userId),
              isNull(botsSkills.deletedAt),
              inArray(botsSkills.id, deduped),
            ),
          );
        const ownedSet = new Set(owned.map((r) => r.id));
        validIds = deduped.filter((id) => ownedSet.has(id));
      }

      assertBotSkillLimit(validIds.length);

      await tx.delete(botsBotSkills).where(eq(botsBotSkills.botId, botId));
      if (validIds.length > 0) {
        await tx.insert(botsBotSkills).values(
          validIds.map((skillId) => ({
            botId,
            skillId,
          })),
        );
      }

      return bot;
    });
  }

  // Serialize per-user skill slug uniqueness and 100/20 cap checks under MySQL REPEATABLE READ.
  private async lockUserRow(tx: QueryDb, userId: string): Promise<void> {
    await tx
      .select({ id: botsUsers.id })
      .from(botsUsers)
      .where(eq(botsUsers.id, userId))
      .for('update')
      .limit(1);
  }

  private async loadMountedBotIdsMap(
    db: QueryDb,
    userId: string,
    skillIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (skillIds.length === 0) {
      return map;
    }
    const rows = await db
      .select({
        skillId: botsBotSkills.skillId,
        botId: botsBotSkills.botId,
      })
      .from(botsBotSkills)
      .innerJoin(botsBots, eq(botsBotSkills.botId, botsBots.id))
      .where(
        and(
          inArray(botsBotSkills.skillId, [...skillIds]),
          eq(botsBots.userId, userId),
          isNull(botsBots.deletedAt),
        ),
      );
    for (const row of rows) {
      const list = map.get(row.skillId) ?? [];
      list.push(row.botId);
      map.set(row.skillId, list);
    }
    return map;
  }
}

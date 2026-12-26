import { randomUUID } from 'node:crypto';
import {
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  type BotListingDetailDto,
  type BotListingSnapshot,
  type BotListingSummaryDto,
} from '@bots/protocol';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import {
  botsBotConnectors,
  botsBotListings,
  botsBotSkills,
  botsBots,
  botsMcpConnectors,
  botsSkills,
  botsUsers,
} from '../db/schema.js';
import {
  assertListingSnapshotSafe,
  assertListingUserLimit,
  buildListingSnapshot,
  deduplicateSkillSlug,
  ListingForbiddenError,
  ListingNotFoundError,
  ListingSourceBotNotFoundError,
  parseBundledSkillsJson,
  parseConnectorDeclarationsJson,
  toBotListingDetailDto,
  toBotListingSummaryDto,
  type InstallListingResult,
} from './listing-types.js';
import { parseTargetPreference, toBotDto, toMcpConnectorDto, toSkillDto } from './mappers.js';
import { SkillLimitExceededError } from './skill-types.js';

type QueryDb = Pick<MySql2Database, 'select'>;

export class MysqlListingStore {
  constructor(private readonly db: MySql2Database) {}

  async listListings(): Promise<BotListingSummaryDto[]> {
    const rows = await this.db
      .select()
      .from(botsBotListings)
      .orderBy(desc(botsBotListings.createdAt));
    return rows.map(toBotListingSummaryDto);
  }

  async getListingById(listingId: string): Promise<BotListingDetailDto | null> {
    const rows = await this.db
      .select()
      .from(botsBotListings)
      .where(eq(botsBotListings.id, listingId))
      .limit(1);
    return rows[0] ? toBotListingDetailDto(rows[0]) : null;
  }

  async previewListing(
    botId: string,
    authorUserId: string,
  ): Promise<BotListingSnapshot> {
    return this.buildSnapshotForBot(this.db, botId, authorUserId);
  }

  async publishListing(
    botId: string,
    authorUserId: string,
  ): Promise<BotListingDetailDto> {
    return this.db.transaction(async (tx) => {
      const authorRow = await this.lockUserRow(tx, authorUserId);
      const snapshot = await this.buildSnapshotForBot(tx, botId, authorUserId);
      assertListingSnapshotSafe(snapshot);

      const countRows = await tx
        .select({ count: sql<number>`count(*)` })
        .from(botsBotListings)
        .where(eq(botsBotListings.authorUserId, authorUserId));
      assertListingUserLimit(Number(countRows[0]?.count ?? 0));

      const now = new Date();
      const row: typeof botsBotListings.$inferSelect = {
        id: randomUUID(),
        authorUserId,
        authorDisplayName: authorRow?.displayName ?? 'Creator',
        sourceBotId: botId,
        name: snapshot.name,
        description: snapshot.description,
        avatar: snapshot.avatar,
        systemPrompt: snapshot.systemPrompt,
        executionEnabled: snapshot.executionEnabled,
        webSearchEnabled: snapshot.webSearchEnabled,
        targetPreference: snapshot.targetPreference,
        bundledSkillsJson: JSON.stringify(snapshot.bundledSkills),
        connectorDeclarationsJson: JSON.stringify(
          snapshot.connectorDeclarations,
        ),
        createdAt: now,
        updatedAt: now,
      };
      await tx.insert(botsBotListings).values(row);
      return toBotListingDetailDto(row);
    });
  }

  async unpublishListing(listingId: string, userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const rows = await tx
        .select({
          id: botsBotListings.id,
          authorUserId: botsBotListings.authorUserId,
        })
        .from(botsBotListings)
        .where(eq(botsBotListings.id, listingId))
        .for('update')
        .limit(1);
      const existing = rows[0];
      if (!existing) {
        throw new ListingNotFoundError(listingId);
      }
      if (existing.authorUserId !== userId) {
        throw new ListingForbiddenError();
      }
      await tx.delete(botsBotListings).where(eq(botsBotListings.id, listingId));
    });
  }

  async installListing(
    listingId: string,
    installerUserId: string,
  ): Promise<InstallListingResult> {
    return this.db.transaction(async (tx) => {
      // Same concurrency primitive as MysqlSkillStore: serialize per-user quota and slug allocation.
      await this.lockUserRow(tx, installerUserId);

      const listingRows = await tx
        .select()
        .from(botsBotListings)
        .where(eq(botsBotListings.id, listingId))
        .limit(1);
      const listing = listingRows[0];
      if (!listing) {
        throw new ListingNotFoundError(listingId);
      }

      const bundledSkills = parseBundledSkillsJson(listing.bundledSkillsJson);
      const recommendedConnectors = parseConnectorDeclarationsJson(
        listing.connectorDeclarationsJson,
      );

      if (bundledSkills.length > MAX_SKILLS_PER_BOT) {
        throw new SkillLimitExceededError(
          `Maximum mounted skills per Bot (${MAX_SKILLS_PER_BOT}) exceeded`,
        );
      }

      const existingSkillRows = await tx
        .select({ slug: botsSkills.slug })
        .from(botsSkills)
        .where(
          and(
            eq(botsSkills.userId, installerUserId),
            isNull(botsSkills.deletedAt),
          ),
        );

      if (existingSkillRows.length + bundledSkills.length > MAX_SKILLS_PER_USER) {
        throw new SkillLimitExceededError(
          `Maximum active skills per user (${MAX_SKILLS_PER_USER}) reached`,
        );
      }

      const now = new Date();
      const botId = randomUUID();
      const botRow: typeof botsBots.$inferSelect = {
        id: botId,
        userId: installerUserId,
        name: listing.name,
        description: listing.description,
        avatar: listing.avatar,
        systemPrompt: listing.systemPrompt,
        memoryNotes: '',
        executionEnabled: listing.executionEnabled,
        webSearchEnabled: listing.webSearchEnabled,
        targetPreference: parseTargetPreference(listing.targetPreference),
        preferredMachineId: null,
        modelTier: null,
        maxStepsPerRun: null,
        maxSpendCents: null,
        isDefault: false,
        sdkSessionId: null,
        archivedAt: null,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      await tx.insert(botsBots).values(botRow);

      const takenSlugs = new Set(existingSkillRows.map((r) => r.slug));
      const clonedSkills = [];
      const skillRowsToInsert: Array<typeof botsSkills.$inferInsert> = [];
      const joinRowsToInsert: Array<typeof botsBotSkills.$inferInsert> = [];

      for (const tpl of bundledSkills) {
        const slug = deduplicateSkillSlug(tpl.slug, takenSlugs);
        takenSlugs.add(slug);
        const skillRow: typeof botsSkills.$inferSelect = {
          id: randomUUID(),
          userId: installerUserId,
          name: tpl.name,
          slug,
          description: tpl.description,
          content: tpl.content,
          deletedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        skillRowsToInsert.push(skillRow);
        joinRowsToInsert.push({ botId, skillId: skillRow.id, createdAt: now });
        clonedSkills.push(toSkillDto(skillRow, [botId]));
      }

      if (skillRowsToInsert.length > 0) {
        await tx.insert(botsSkills).values(skillRowsToInsert);
        await tx.insert(botsBotSkills).values(joinRowsToInsert);
      }

      return {
        bot: toBotDto(
          botRow,
          [],
          clonedSkills.map((s) => s.id),
        ),
        clonedSkills,
        recommendedConnectors,
      };
    });
  }

  private async lockUserRow(
    tx: QueryDb,
    userId: string,
  ): Promise<{ id: string; displayName: string } | null> {
    const rows = await tx
      .select({ id: botsUsers.id, displayName: botsUsers.displayName })
      .from(botsUsers)
      .where(eq(botsUsers.id, userId))
      .for('update')
      .limit(1);
    return rows[0] ?? null;
  }

  private async buildSnapshotForBot(
    db: QueryDb,
    botId: string,
    authorUserId: string,
  ): Promise<BotListingSnapshot> {
    const botRows = await db
      .select()
      .from(botsBots)
      .where(
        and(
          eq(botsBots.id, botId),
          eq(botsBots.userId, authorUserId),
          isNull(botsBots.deletedAt),
        ),
      )
      .limit(1);
    const bot = botRows[0];
    if (!bot) {
      throw new ListingSourceBotNotFoundError(botId);
    }

    const skillJoinRows = await db
      .select({ skillId: botsBotSkills.skillId })
      .from(botsBotSkills)
      .where(eq(botsBotSkills.botId, botId));
    const skillIds = skillJoinRows.map((r) => r.skillId);
    const skillRows =
      skillIds.length > 0
        ? await db
            .select()
            .from(botsSkills)
            .where(
              and(
                eq(botsSkills.userId, authorUserId),
                isNull(botsSkills.deletedAt),
                inArray(botsSkills.id, skillIds),
              ),
            )
        : [];

    const connJoinRows = await db
      .select({ connectorId: botsBotConnectors.connectorId })
      .from(botsBotConnectors)
      .where(eq(botsBotConnectors.botId, botId));
    const connIds = connJoinRows.map((r) => r.connectorId);
    const connRows =
      connIds.length > 0
        ? await db
            .select()
            .from(botsMcpConnectors)
            .where(
              and(
                eq(botsMcpConnectors.userId, authorUserId),
                isNull(botsMcpConnectors.deletedAt),
                inArray(botsMcpConnectors.id, connIds),
              ),
            )
        : [];

    return buildListingSnapshot(
      toBotDto(bot),
      skillRows.map((r) => toSkillDto(r)),
      connRows.map((r) => toMcpConnectorDto(r)),
    );
  }
}

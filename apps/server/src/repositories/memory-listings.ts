import { randomUUID } from 'node:crypto';
import {
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  type BotDto,
  type BotListingDetailDto,
  type BotListingSnapshot,
  type BotListingSummaryDto,
  type McpConnectorDto,
  type SkillDto,
} from '@bots/protocol';
import {
  assertListingSnapshotSafe,
  assertListingUserLimit,
  buildListingSnapshot,
  deduplicateSkillSlug,
  ListingForbiddenError,
  ListingNotFoundError,
  ListingSourceBotNotFoundError,
  type InstallListingResult,
} from './listing-types.js';
import type { CreateDerivedBotInput } from './bot-defaults.js';
import { SkillLimitExceededError } from './skill-types.js';
import type { CreateSkillInput } from './skill-types.js';

export interface InMemoryListingDeps {
  getAuthorDisplayName(userId: string): string | null;
  findBotForUser(botId: string, userId: string): BotDto | null;
  listSkillsByIds(userId: string, ids: readonly string[]): SkillDto[];
  listAllSkillsByUserId(userId: string): SkillDto[];
  listConnectorsByIds(userId: string, ids: readonly string[]): McpConnectorDto[];
  createDerivedBotSync(input: CreateDerivedBotInput): BotDto;
  createSkillSync(input: CreateSkillInput): SkillDto;
  hydrateBotDto(botId: string, userId: string): BotDto | null;
}

function toSummary(detail: BotListingDetailDto): BotListingSummaryDto {
  const {
    systemPrompt: _prompt,
    bundledSkills: _skills,
    connectorDeclarations: _conns,
    ...summary
  } = detail;
  return summary;
}

function cloneDetail(detail: BotListingDetailDto): BotListingDetailDto {
  return {
    ...detail,
    bundledSkills: detail.bundledSkills.map((s) => ({ ...s })),
    connectorDeclarations: detail.connectorDeclarations.map((c) => ({ ...c })),
  };
}

export class InMemoryListingStore {
  private readonly listingsById = new Map<string, BotListingDetailDto>();

  constructor(private readonly deps: InMemoryListingDeps) {}

  listListings(): BotListingSummaryDto[] {
    return Array.from(this.listingsById.values())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(toSummary);
  }

  getListingById(listingId: string): BotListingDetailDto | null {
    const existing = this.listingsById.get(listingId);
    return existing ? cloneDetail(existing) : null;
  }

  private buildSnapshotForBot(
    bot: BotDto,
    authorUserId: string,
  ): BotListingSnapshot {
    const skills = this.deps.listSkillsByIds(authorUserId, bot.skillIds);
    const connectors = this.deps.listConnectorsByIds(
      authorUserId,
      bot.connectorIds ?? [],
    );
    return buildListingSnapshot(bot, skills, connectors);
  }

  previewListing(botId: string, authorUserId: string): BotListingSnapshot {
    const bot = this.deps.findBotForUser(botId, authorUserId);
    if (!bot) {
      throw new ListingSourceBotNotFoundError(botId);
    }
    return this.buildSnapshotForBot(bot, authorUserId);
  }

  publishListing(botId: string, authorUserId: string): BotListingDetailDto {
    const bot = this.deps.findBotForUser(botId, authorUserId);
    if (!bot) {
      throw new ListingSourceBotNotFoundError(botId);
    }

    const snapshot = this.buildSnapshotForBot(bot, authorUserId);
    assertListingSnapshotSafe(snapshot);

    let authorCount = 0;
    for (const item of this.listingsById.values()) {
      if (item.authorUserId === authorUserId) {
        authorCount += 1;
      }
    }
    assertListingUserLimit(authorCount);

    const nowIso = new Date().toISOString();
    const detail: BotListingDetailDto = {
      id: randomUUID(),
      authorUserId,
      authorDisplayName:
        this.deps.getAuthorDisplayName(authorUserId) ?? 'Creator',
      sourceBotId: botId,
      name: snapshot.name,
      description: snapshot.description,
      avatar: snapshot.avatar,
      systemPrompt: snapshot.systemPrompt,
      executionEnabled: snapshot.executionEnabled,
      webSearchEnabled: snapshot.webSearchEnabled,
      targetPreference: snapshot.targetPreference,
      skillCount: snapshot.bundledSkills.length,
      connectorCount: snapshot.connectorDeclarations.length,
      bundledSkills: snapshot.bundledSkills,
      connectorDeclarations: snapshot.connectorDeclarations,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.listingsById.set(detail.id, detail);
    return cloneDetail(detail);
  }

  unpublishListing(listingId: string, userId: string): void {
    const existing = this.listingsById.get(listingId);
    if (!existing) {
      throw new ListingNotFoundError(listingId);
    }
    if (existing.authorUserId !== userId) {
      throw new ListingForbiddenError();
    }
    this.listingsById.delete(listingId);
  }

  installListing(
    listingId: string,
    installerUserId: string,
  ): InstallListingResult {
    const listing = this.listingsById.get(listingId);
    if (!listing) {
      throw new ListingNotFoundError(listingId);
    }

    // Validate quotas synchronously before mutating any state so rollback is exact.
    if (listing.bundledSkills.length > MAX_SKILLS_PER_BOT) {
      throw new SkillLimitExceededError(
        `Maximum mounted skills per Bot (${MAX_SKILLS_PER_BOT}) exceeded`,
      );
    }
    const existingSkills = this.deps.listAllSkillsByUserId(installerUserId);
    if (existingSkills.length + listing.bundledSkills.length > MAX_SKILLS_PER_USER) {
      throw new SkillLimitExceededError(
        `Maximum active skills per user (${MAX_SKILLS_PER_USER}) reached`,
      );
    }

    const takenSlugs = new Set(existingSkills.map((s) => s.slug));
    const allocatedSlugs = listing.bundledSkills.map((tpl) => {
      const slug = deduplicateSkillSlug(tpl.slug, takenSlugs);
      takenSlugs.add(slug);
      return slug;
    });

    const bot = this.deps.createDerivedBotSync({
      userId: installerUserId,
      name: listing.name,
      description: listing.description,
      avatar: listing.avatar,
      systemPrompt: listing.systemPrompt,
      memoryNotes: '',
      executionEnabled: listing.executionEnabled,
      webSearchEnabled: listing.webSearchEnabled,
      targetPreference: listing.targetPreference,
      preferredMachineId: null,
      modelTier: null,
    });

    const clonedSkills = listing.bundledSkills.map((tpl, idx) =>
      this.deps.createSkillSync({
        userId: installerUserId,
        name: tpl.name,
        slug: allocatedSlugs[idx]!,
        description: tpl.description,
        content: tpl.content,
        mountBotIds: [bot.id],
      }),
    );

    const hydratedBot = this.deps.hydrateBotDto(bot.id, installerUserId) ?? {
      ...bot,
      skillIds: clonedSkills.map((s) => s.id),
    };

    return {
      bot: hydratedBot,
      clonedSkills,
      recommendedConnectors: listing.connectorDeclarations.map((c) => ({ ...c })),
    };
  }
}

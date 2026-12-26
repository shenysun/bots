import {
  BotListingConnectorDeclarationSchema,
  BotListingSkillSnapshotSchema,
  MAX_LISTINGS_PER_USER,
  SKILL_SLUG_MAX_LENGTH,
  SkillSlugSchema,
  type BotDto,
  type BotListingConnectorDeclaration,
  type BotListingDetailDto,
  type BotListingSkillSnapshot,
  type BotListingSnapshot,
  type BotListingSummaryDto,
  type ListingSafetyFinding,
  type McpConnectorAuthType,
  type McpConnectorTransport,
  type SkillDto,
} from '@bots/protocol';
import { z } from 'zod';
import { isPrivateOrLoopbackHost } from '../connectors/validation.js';
import type { botsBotListings } from '../db/schema.js';
import {
  formatSafetyBlockedErrorMessage,
  hasBlockingListingFindings,
  scanListingSnapshot,
} from '../skills/skill-secret-guard.js';
import { parseTargetPreference } from './mappers.js';

export class ListingLimitExceededError extends Error {
  constructor(limit = MAX_LISTINGS_PER_USER) {
    super(`Maximum published listings per user (${limit}) reached`);
    this.name = 'ListingLimitExceededError';
  }
}

export class ListingNotFoundError extends Error {
  constructor(listingId: string) {
    super(`Bot listing not found: ${listingId}`);
    this.name = 'ListingNotFoundError';
  }
}

export class ListingForbiddenError extends Error {
  constructor(message = 'You do not have permission to modify this listing') {
    super(message);
    this.name = 'ListingForbiddenError';
  }
}

export class ListingSourceBotNotFoundError extends Error {
  constructor(botId: string) {
    super(`Source Bot not found: ${botId}`);
    this.name = 'ListingSourceBotNotFoundError';
  }
}

export class ListingSecretBlockedError extends Error {
  readonly findings: ListingSafetyFinding[];

  constructor(findings: readonly ListingSafetyFinding[]) {
    super(formatSafetyBlockedErrorMessage('Bot Listing', findings));
    this.name = 'ListingSecretBlockedError';
    this.findings = findings.map((f) => ({ ...f }));
  }
}

export function assertListingSnapshotSafe(snapshot: BotListingSnapshot): void {
  const findings = scanListingSnapshot(snapshot);
  if (hasBlockingListingFindings(findings)) {
    throw new ListingSecretBlockedError(
      findings.filter((f) => f.severity === 'block'),
    );
  }
}

export interface InstallListingResult {
  bot: BotDto;
  clonedSkills: SkillDto[];
  recommendedConnectors: BotListingConnectorDeclaration[];
}

export interface ListingStore {
  listListings(): Promise<BotListingSummaryDto[]>;
  getListingById(listingId: string): Promise<BotListingDetailDto | null>;
  previewListing(
    botId: string,
    authorUserId: string,
  ): Promise<BotListingSnapshot>;
  publishListing(
    botId: string,
    authorUserId: string,
  ): Promise<BotListingDetailDto>;
  unpublishListing(listingId: string, userId: string): Promise<void>;
  installListing(
    listingId: string,
    installerUserId: string,
  ): Promise<InstallListingResult>;
}

export interface ListingConnectorSource {
  name: string;
  slug: string;
  transport: McpConnectorTransport;
  authType: McpConnectorAuthType;
  url: string;
}

const BundledSkillsArraySchema = z.array(BotListingSkillSnapshotSchema);
const ConnectorDeclarationsArraySchema = z.array(
  BotListingConnectorDeclarationSchema,
);

export function assertListingUserLimit(activeCount: number): void {
  if (activeCount >= MAX_LISTINGS_PER_USER) {
    throw new ListingLimitExceededError(MAX_LISTINGS_PER_USER);
  }
}

/**
 * Strips URL userinfo, query strings, and fragments; redacts private,
 * loopback, non-HTTP(S), or unparseable URLs to an empty string.
 */
export function sanitizeConnectorUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return '';
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    return '';
  }
  return `${parsed.origin}${parsed.pathname}`;
}

export function sanitizeListingConnector(
  connector: ListingConnectorSource,
): BotListingConnectorDeclaration {
  return {
    name: connector.name,
    slug: connector.slug,
    transport: connector.transport,
    authType: connector.authType,
    url: sanitizeConnectorUrl(connector.url),
  };
}

/**
 * Deterministically builds an immutable, privacy-sanitized listing snapshot
 * using an explicit allowlist so private memories, machine bindings, session
 * IDs, connector headers, and OAuth secrets can never leak.
 */
export function buildListingSnapshot(
  bot: Pick<
    BotDto,
    | 'name'
    | 'description'
    | 'avatar'
    | 'systemPrompt'
    | 'executionEnabled'
    | 'webSearchEnabled'
    | 'targetPreference'
  >,
  skills: readonly Pick<SkillDto, 'name' | 'slug' | 'description' | 'content'>[],
  connectors: readonly ListingConnectorSource[],
): BotListingSnapshot {
  return {
    name: bot.name,
    description: bot.description,
    avatar: bot.avatar,
    systemPrompt: bot.systemPrompt,
    executionEnabled: bot.executionEnabled,
    webSearchEnabled: bot.webSearchEnabled,
    targetPreference: bot.targetPreference,
    bundledSkills: skills.map((s) => ({
      name: s.name,
      slug: s.slug,
      description: s.description,
      content: s.content,
    })),
    connectorDeclarations: connectors.map(sanitizeListingConnector),
  };
}

function normalizeSkillSlugBase(rawSlug: string): string {
  const normalized = rawSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SKILL_SLUG_MAX_LENGTH)
    .replace(/-+$/g, '');
  if (normalized.length > 0 && SkillSlugSchema.safeParse(normalized).success) {
    return normalized;
  }
  return 'skill';
}

/**
 * Returns a collision-free kebab-case skill slug strictly within
 * `SKILL_SLUG_MAX_LENGTH` (63 chars) and matching `SkillSlugSchema`.
 */
export function deduplicateSkillSlug(
  rawSlug: string,
  takenSlugs: ReadonlySet<string>,
): string {
  const base = normalizeSkillSlugBase(rawSlug);
  if (!takenSlugs.has(base)) {
    return base;
  }
  for (let n = 2; n < 10_000; n += 1) {
    const suffix = `-${n}`;
    const maxPrefixLen = SKILL_SLUG_MAX_LENGTH - suffix.length;
    const prefix = base.slice(0, maxPrefixLen).replace(/-+$/g, '') || 'skill';
    const candidate = `${prefix}${suffix}`;
    if (!takenSlugs.has(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Unable to allocate unique skill slug for "${base}"`);
}

export function parseBundledSkillsJson(
  raw: string,
): BotListingSkillSnapshot[] {
  try {
    const parsed = BundledSkillsArraySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

export function parseConnectorDeclarationsJson(
  raw: string,
): BotListingConnectorDeclaration[] {
  try {
    const parsed = ConnectorDeclarationsArraySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function mapBotListingRow(row: typeof botsBotListings.$inferSelect) {
  const bundledSkills = parseBundledSkillsJson(row.bundledSkillsJson);
  const connectorDeclarations = parseConnectorDeclarationsJson(
    row.connectorDeclarationsJson,
  );
  const summary: BotListingSummaryDto = {
    id: row.id,
    authorUserId: row.authorUserId,
    authorDisplayName: row.authorDisplayName,
    sourceBotId: row.sourceBotId ?? null,
    name: row.name,
    description: row.description,
    avatar: row.avatar,
    executionEnabled: row.executionEnabled,
    webSearchEnabled: row.webSearchEnabled,
    targetPreference: parseTargetPreference(row.targetPreference),
    skillCount: bundledSkills.length,
    connectorCount: connectorDeclarations.length,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
  return { summary, bundledSkills, connectorDeclarations };
}

export function toBotListingSummaryDto(
  row: typeof botsBotListings.$inferSelect,
): BotListingSummaryDto {
  return mapBotListingRow(row).summary;
}

export function toBotListingDetailDto(
  row: typeof botsBotListings.$inferSelect,
): BotListingDetailDto {
  const { summary, bundledSkills, connectorDeclarations } =
    mapBotListingRow(row);
  return {
    ...summary,
    systemPrompt: row.systemPrompt,
    bundledSkills,
    connectorDeclarations,
  };
}

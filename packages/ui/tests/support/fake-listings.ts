import type {
  BotDto,
  BotListingConnectorDeclaration,
  BotListingDetailDto,
  BotListingSkillSnapshot,
  BotListingSnapshot,
  BotListingSummaryDto,
  ErrorCode,
  ListingSafetyFinding,
  SkillDto,
} from '@bots/protocol';
import { DEV_USER } from './fake-channel.js';

const NOW = '2026-12-23T00:00:00.000Z';

export interface FakeListingPreviewOverride {
  readonly bundledSkills?: readonly BotListingSkillSnapshot[];
  readonly connectorDeclarations?: readonly BotListingConnectorDeclaration[];
  readonly safetyFindings?: readonly ListingSafetyFinding[];
  readonly publishSafetyFindings?: readonly ListingSafetyFinding[];
}

export interface FakeListingRpcContext {
  readonly getBots: () => readonly BotDto[];
  readonly addClonedBot: (bot: BotDto) => void;
  readonly previewOverrides?: Readonly<
    Record<string, FakeListingPreviewOverride>
  >;
}

export type FakeListingRpcResult =
  | { readonly ok: true; readonly data: unknown }
  | {
      readonly ok: false;
      readonly code: ErrorCode;
      readonly message: string;
      readonly details?: unknown;
    };

function toSummary(detail: BotListingDetailDto): BotListingSummaryDto {
  const {
    systemPrompt: _sp,
    bundledSkills,
    connectorDeclarations,
    ...summary
  } = detail;
  return {
    ...summary,
    skillCount: bundledSkills.length,
    connectorCount: connectorDeclarations.length,
  };
}

export class FakeListingsStore {
  private listings: BotListingDetailDto[] = [];
  private listingSeq = 0;
  private botSeq = 0;
  private skillSeq = 0;

  seed(listing: BotListingDetailDto): void {
    this.listings = [...this.listings, listing];
  }

  all(): BotListingDetailDto[] {
    return [...this.listings];
  }

  handle(
    method: string,
    params: unknown,
    ctx: FakeListingRpcContext,
  ): FakeListingRpcResult | null {
    switch (method) {
      case 'listings.list':
        return {
          ok: true,
          data: { listings: this.listings.map(toSummary) },
        };

      case 'listings.get': {
        const { listingId } = params as { listingId: string };
        const found = this.listings.find((l) => l.id === listingId);
        if (!found) {
          return {
            ok: false,
            code: 'NOT_FOUND',
            message: `Listing not found: ${listingId}`,
          };
        }
        return { ok: true, data: { listing: found } };
      }

      case 'listings.preview': {
        const { botId } = params as { botId: string };
        const snapshot = this.buildSnapshot(botId, ctx);
        if (!snapshot) {
          return {
            ok: false,
            code: 'NOT_FOUND',
            message: `Bot not found: ${botId}`,
          };
        }
        const safetyFindings = [
          ...(ctx.previewOverrides?.[botId]?.safetyFindings ?? []),
        ];
        return { ok: true, data: { snapshot, safetyFindings } };
      }

      case 'listings.publish': {
        const { botId } = params as { botId: string };
        const snapshot = this.buildSnapshot(botId, ctx);
        if (!snapshot) {
          return {
            ok: false,
            code: 'NOT_FOUND',
            message: `Bot not found: ${botId}`,
          };
        }
        const override = ctx.previewOverrides?.[botId];
        const findings =
          override?.publishSafetyFindings ?? override?.safetyFindings ?? [];
        const blocking = findings.filter((f) => f.severity === 'block');
        if (blocking.length > 0) {
          const kinds = [...new Set(blocking.map((f) => f.kind))].join(', ');
          return {
            ok: false,
            code: 'VALIDATION_ERROR',
            message: `Bot Listing contains blocked credentials (${kinds}). Remove sensitive secrets and use placeholders instead.`,
            details: { findings: blocking },
          };
        }
        this.listingSeq += 1;
        const detail: BotListingDetailDto = {
          id: `listing-${this.listingSeq}`,
          authorUserId: DEV_USER.id,
          authorDisplayName: DEV_USER.displayName,
          sourceBotId: botId,
          name: snapshot.name,
          description: snapshot.description,
          avatar: snapshot.avatar,
          executionEnabled: snapshot.executionEnabled,
          webSearchEnabled: snapshot.webSearchEnabled,
          targetPreference: snapshot.targetPreference,
          skillCount: snapshot.bundledSkills.length,
          connectorCount: snapshot.connectorDeclarations.length,
          systemPrompt: snapshot.systemPrompt,
          bundledSkills: [...snapshot.bundledSkills],
          connectorDeclarations: [...snapshot.connectorDeclarations],
          createdAt: NOW,
          updatedAt: NOW,
        };
        this.listings = [detail, ...this.listings];
        return { ok: true, data: { listing: detail } };
      }

      case 'listings.unpublish': {
        const { listingId } = params as { listingId: string };
        const found = this.listings.find((l) => l.id === listingId);
        if (!found) {
          return {
            ok: false,
            code: 'NOT_FOUND',
            message: `Listing not found: ${listingId}`,
          };
        }
        if (found.authorUserId !== DEV_USER.id) {
          return {
            ok: false,
            code: 'FORBIDDEN',
            message: 'Only the author can unpublish this listing',
          };
        }
        this.listings = this.listings.filter((l) => l.id !== listingId);
        return { ok: true, data: { deleted: true, listingId } };
      }

      case 'listings.install': {
        const { listingId } = params as { listingId: string };
        const found = this.listings.find((l) => l.id === listingId);
        if (!found) {
          return {
            ok: false,
            code: 'NOT_FOUND',
            message: `Listing not found: ${listingId}`,
          };
        }
        this.botSeq += 1;
        const botId = `bot-installed-${this.botSeq}`;
        const clonedSkills: SkillDto[] = found.bundledSkills.map((s) => {
          this.skillSeq += 1;
          return {
            id: `skill-cloned-${this.skillSeq}`,
            name: s.name,
            slug: s.slug,
            description: s.description,
            content: s.content,
            mountedBotIds: [botId],
            createdAt: NOW,
            updatedAt: NOW,
          };
        });
        const bot: BotDto = {
          id: botId,
          userId: DEV_USER.id,
          name: found.name,
          description: found.description,
          avatar: found.avatar,
          systemPrompt: found.systemPrompt,
          memoryNotes: '',
          executionEnabled: found.executionEnabled,
          webSearchEnabled: found.webSearchEnabled,
          targetPreference: found.targetPreference,
          skillIds: clonedSkills.map((s) => s.id),
          secretIds: [],
          connectorIds: [],
          isDefault: false,
          createdAt: NOW,
          updatedAt: NOW,
        };
        ctx.addClonedBot(bot);
        return {
          ok: true,
          data: {
            bot,
            clonedSkills,
            recommendedConnectors: [...found.connectorDeclarations],
          },
        };
      }

      default:
        return null;
    }
  }

  private buildSnapshot(
    botId: string,
    ctx: FakeListingRpcContext,
  ): BotListingSnapshot | null {
    const bot = ctx.getBots().find((b) => b.id === botId);
    if (!bot) return null;
    const override = ctx.previewOverrides?.[botId];
    return {
      name: bot.name,
      description: bot.description,
      avatar: bot.avatar,
      systemPrompt: bot.systemPrompt,
      executionEnabled: bot.executionEnabled,
      webSearchEnabled: bot.webSearchEnabled,
      targetPreference: bot.targetPreference,
      bundledSkills: [...(override?.bundledSkills ?? [])],
      connectorDeclarations: [...(override?.connectorDeclarations ?? [])],
    };
  }
}

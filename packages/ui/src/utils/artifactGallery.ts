import type {
  ArtifactKind,
  ArtifactSummaryDto,
  BotDto,
  GroupDto,
} from '@bots/protocol';
import { resolveEditInChatSessionId } from './artifactCards.js';

export type ArtifactGalleryKindFilter = 'all' | ArtifactKind;

export interface ArtifactGalleryFilterInput {
  readonly artifacts: readonly ArtifactSummaryDto[];
  readonly searchQuery: string;
  readonly kindFilter: ArtifactGalleryKindFilter;
  readonly pinnedOnly: boolean;
  readonly bots: readonly BotDto[];
  readonly groups: readonly GroupDto[];
}

export interface ArtifactSourceInfo {
  readonly label: string;
  readonly isFallback: boolean;
  readonly targetSessionId: string | null;
  readonly fallbackBotName: string | null;
}

export function resolveArtifactSourceInfo(
  sourceSessionId: string | null,
  bots: readonly BotDto[],
  groups: readonly GroupDto[],
): ArtifactSourceInfo {
  if (sourceSessionId) {
    const bot = bots.find((b) => b.id === sourceSessionId);
    if (bot) {
      return {
        label: bot.name,
        isFallback: false,
        targetSessionId: bot.id,
        fallbackBotName: null,
      };
    }
    const group = groups.find((g) => g.id === sourceSessionId);
    if (group) {
      return {
        label: group.name,
        isFallback: false,
        targetSessionId: group.id,
        fallbackBotName: null,
      };
    }
  }

  const fallback = resolveEditInChatSessionId({
    sourceSessionId,
    bots,
    groups,
  });
  const fallbackBot = fallback.sessionId
    ? bots.find((b) => b.id === fallback.sessionId)
    : null;
  return {
    label: sourceSessionId ? '来源对话已删除' : '未关联来源对话',
    isFallback: true,
    targetSessionId: fallback.sessionId,
    fallbackBotName: fallbackBot?.name ?? null,
  };
}

export function resolveArtifactAuthorName(
  artifact: ArtifactSummaryDto,
  bots: readonly BotDto[],
): string {
  const lastAuthor = bots.find((b) => b.id === artifact.lastAuthorBotId);
  if (lastAuthor) return lastAuthor.name;
  const creator = bots.find((b) => b.id === artifact.creatorBotId);
  if (creator) return creator.name;
  return '未知 Bot';
}

export function filterGalleryArtifacts(
  input: ArtifactGalleryFilterInput,
): ArtifactSummaryDto[] {
  const query = input.searchQuery.trim().toLowerCase();
  const botNameById = new Map<string, string>();
  for (const bot of input.bots) {
    botNameById.set(bot.id, bot.name.toLowerCase());
  }
  const groupNameById = new Map<string, string>();
  for (const group of input.groups) {
    groupNameById.set(group.id, group.name.toLowerCase());
  }

  return input.artifacts.filter((artifact) => {
    if (input.pinnedOnly && !artifact.pinned) {
      return false;
    }
    if (input.kindFilter !== 'all' && artifact.kind !== input.kindFilter) {
      return false;
    }
    if (!query) {
      return true;
    }

    if (artifact.title.toLowerCase().includes(query)) {
      return true;
    }
    if (artifact.summary && artifact.summary.toLowerCase().includes(query)) {
      return true;
    }
    if (artifact.sourceSessionId) {
      const sourceName =
        botNameById.get(artifact.sourceSessionId) ??
        groupNameById.get(artifact.sourceSessionId);
      if (sourceName && sourceName.includes(query)) {
        return true;
      }
    }
    const creatorName = botNameById.get(artifact.creatorBotId);
    if (creatorName && creatorName.includes(query)) {
      return true;
    }
    const lastAuthorName = botNameById.get(artifact.lastAuthorBotId);
    if (lastAuthorName && lastAuthorName.includes(query)) {
      return true;
    }
    return false;
  });
}

/**
 * Strips common Markdown syntax into a compact plain-text excerpt suitable for
 * lightweight Gallery cover cards without invoking a full Markdown parser.
 */
export function extractMarkdownPlainExcerpt(
  markdown: string,
  maxLength = 240,
): string {
  const cleaned = markdown
    .replace(/\r\n?/g, '\n')
    // Remove fenced code block delimiters while keeping inner text compact
    .replace(/^[ \t]*(?:```|~~~)[^\n]*$/gm, '')
    // Replace Markdown images ![alt](url) -> alt
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    // Replace Markdown links [label](url) -> label
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Remove inline code backticks
    .replace(/`([^`]+)`/g, '$1')
    // Strip simple HTML tags
    .replace(/<[^>]+>/g, '')
    // Remove horizontal rules
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '')
    // Strip leading heading, blockquote, and list markers
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|(?:[-*+]|\d+\.)[ \t]+)/gm, '')
    // Strip emphasis / strikethrough delimiters
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(^|[\s(])([*_])([^*_\s][^*_]*?)\2(?=[\s).,!?;:]|$)/g, '$1$3');

  const lines = cleaned
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0);

  const joined = lines.join('\n');
  if (joined.length <= maxLength) {
    return joined;
  }
  return `${joined.slice(0, maxLength).trimEnd()}…`;
}

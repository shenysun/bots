import type { BotDto } from '@bots/protocol';

export interface MentionRange {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

export type MentionCandidate =
  | {
      readonly kind: 'all';
      readonly key: 'all';
      readonly label: '全员';
      readonly description: string;
    }
  | {
      readonly kind: 'bot';
      readonly key: string;
      readonly bot: BotDto;
      readonly label: string;
      readonly description: string;
    };

export interface ParsedInlineMentions {
  readonly mentionAll: boolean;
  readonly mentionBotIds: string[];
}

export const MENTION_ALL_LABEL = '全员';

/**
 * Finds an active `@query` token ending at `caretIndex` when `@` starts the
 * message or immediately follows whitespace (ignoring email-like `foo@bar`).
 */
export function findActiveMentionQuery(
  text: string,
  caretIndex: number,
): MentionRange | null {
  const safeCaret = Math.max(0, Math.min(caretIndex, text.length));
  const beforeCaret = text.slice(0, safeCaret);
  const atIndex = beforeCaret.lastIndexOf('@');
  if (atIndex === -1) return null;
  if (atIndex > 0 && !/\s/.test(beforeCaret[atIndex - 1]!)) {
    return null;
  }
  const query = beforeCaret.slice(atIndex + 1);
  if (/\s/.test(query)) {
    return null;
  }
  return { start: atIndex, end: safeCaret, query };
}

export function filterMentionCandidates(
  members: readonly BotDto[],
  query: string,
): MentionCandidate[] {
  const needle = query.trim().toLowerCase();
  const candidates: MentionCandidate[] = [];

  if (
    needle.length === 0 ||
    MENTION_ALL_LABEL.includes(needle) ||
    'all'.startsWith(needle)
  ) {
    candidates.push({
      kind: 'all',
      key: 'all',
      label: MENTION_ALL_LABEL,
      description: '通知群组内所有成员',
    });
  }

  for (const bot of members) {
    if (needle.length === 0 || bot.name.toLowerCase().includes(needle)) {
      candidates.push({
        kind: 'bot',
        key: bot.id,
        bot,
        label: bot.name,
        description: bot.description,
      });
    }
  }

  return candidates;
}

export function applyMentionSelection(
  text: string,
  range: MentionRange,
  label: string,
): { text: string; caretIndex: number } {
  const insertion = `@${label} `;
  const nextText = text.slice(0, range.start) + insertion + text.slice(range.end);
  return {
    text: nextText,
    caretIndex: range.start + insertion.length,
  };
}

function isBoundaryBefore(text: string, index: number): boolean {
  return index === 0 || /\s/.test(text[index - 1]!);
}

function isBoundaryAfter(text: string, endIndex: number): boolean {
  if (endIndex >= text.length) return true;
  return /[\s,，.。!！?？:：;；)）\]】]/.test(text[endIndex]!);
}

/**
 * Parses typed `@全员` and `@BotName` mentions from a group message.
 * Preserves first-appearance order and deduplicates bot IDs.
 */
export function parseInlineMentions(
  content: string,
  members: readonly BotDto[],
): ParsedInlineMentions {
  const allToken = `@${MENTION_ALL_LABEL}`;
  let searchFrom = 0;
  while (searchFrom < content.length) {
    const idx = content.indexOf(allToken, searchFrom);
    if (idx === -1) break;
    if (
      isBoundaryBefore(content, idx) &&
      isBoundaryAfter(content, idx + allToken.length)
    ) {
      return { mentionAll: true, mentionBotIds: [] };
    }
    searchFrom = idx + allToken.length;
  }

  const lower = content.toLowerCase();
  const hits: Array<{ index: number; length: number; botId: string }> = [];
  for (const bot of members) {
    const needle = `@${bot.name.toLowerCase()}`;
    let pos = 0;
    while (pos < lower.length) {
      const idx = lower.indexOf(needle, pos);
      if (idx === -1) break;
      if (
        isBoundaryBefore(content, idx) &&
        isBoundaryAfter(content, idx + needle.length)
      ) {
        hits.push({ index: idx, length: needle.length, botId: bot.id });
        break;
      }
      pos = idx + needle.length;
    }
  }

  hits.sort((a, b) => a.index - b.index || b.length - a.length);
  const seen = new Set<string>();
  const mentionBotIds: string[] = [];
  for (const hit of hits) {
    if (seen.has(hit.botId)) continue;
    seen.add(hit.botId);
    mentionBotIds.push(hit.botId);
  }
  return { mentionAll: false, mentionBotIds };
}

import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type {
  ChatMessageDto,
  SessionSearchHitDto,
  SessionsSearchResult,
} from '@bots/protocol';
import { stripAttachmentManifest } from '../attachments/multimodal-prompt.js';
import { loadGroupMessages } from '../orchestrator/group-history.js';
import type {
  BotRecord,
  BotsRepository,
  TranscriptSearchTarget,
} from '../repositories/types.js';
import { projectTranscriptToMessages } from './projection.js';

const GROUP_MESSAGES_SUBPATH = 'group-messages';
const MAX_CANDIDATE_SESSIONS = 100;
const MAX_HITS_PER_SESSION = 3;
const MAX_TOTAL_HITS = 20;
const MAX_SNIPPET_LENGTH = 140;

function buildSnippet(cleanContent: string, query: string): string {
  const collapsed = cleanContent.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_SNIPPET_LENGTH) {
    return collapsed;
  }
  const collapsedNeedle = query.replace(/\s+/g, ' ').trim().toLowerCase();
  const foundIdx = collapsed.toLowerCase().indexOf(collapsedNeedle);
  const matchIdx = foundIdx >= 0 ? foundIdx : 0;
  const visibleNeedleLen = Math.min(
    collapsedNeedle.length,
    MAX_SNIPPET_LENGTH - 2,
  );
  const matchCenter = matchIdx + Math.floor(visibleNeedleLen / 2);

  let start = Math.max(0, matchCenter - Math.floor(MAX_SNIPPET_LENGTH / 2));
  const end = Math.min(collapsed.length, start + MAX_SNIPPET_LENGTH);
  if (end - start < MAX_SNIPPET_LENGTH) {
    start = Math.max(0, end - MAX_SNIPPET_LENGTH);
  }

  const hasPrefix = start > 0;
  const hasSuffix = end < collapsed.length;
  const coreLen =
    MAX_SNIPPET_LENGTH - (hasPrefix ? 1 : 0) - (hasSuffix ? 1 : 0);

  let winStart: number;
  let winEnd: number;
  if (!hasPrefix) {
    winStart = 0;
    winEnd = coreLen;
  } else if (!hasSuffix) {
    winEnd = collapsed.length;
    winStart = collapsed.length - coreLen;
  } else {
    winStart = Math.max(
      1,
      Math.min(
        collapsed.length - 1 - coreLen,
        matchCenter - Math.floor(coreLen / 2),
      ),
    );
    winEnd = winStart + coreLen;
  }

  let slice = collapsed.slice(winStart, winEnd);
  if (hasPrefix) slice = slice.trimStart();
  if (hasSuffix) slice = slice.trimEnd();
  return `${hasPrefix ? '…' : ''}${slice}${hasSuffix ? '…' : ''}`;
}

function compareHits(a: SessionSearchHitDto, b: SessionSearchHitDto): number {
  const aMs = Date.parse(a.matchedAt);
  const bMs = Date.parse(b.matchedAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  if (a.matchedAt !== b.matchedAt) {
    return a.matchedAt < b.matchedAt ? 1 : -1;
  }
  if (a.sessionId !== b.sessionId) {
    return a.sessionId < b.sessionId ? -1 : 1;
  }
  if (a.messageId !== b.messageId) {
    return a.messageId < b.messageId ? -1 : 1;
  }
  return 0;
}

async function loadBotProjectedMessages(
  repository: BotsRepository,
  sdkSessionId: string,
): Promise<ChatMessageDto[]> {
  const rawLines = await repository.loadTranscriptEntries({
    sessionId: sdkSessionId,
    subpath: '',
  });
  if (!rawLines || rawLines.length === 0) {
    return [];
  }
  const entries: SessionStoreEntry[] = [];
  for (const line of rawLines) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null) {
        entries.push(parsed as SessionStoreEntry);
      }
    } catch {
      // Skip malformed transcript lines rather than aborting search.
    }
  }
  return projectTranscriptToMessages(entries);
}

function collectNewestHits(input: {
  readonly messages: readonly ChatMessageDto[];
  readonly stripAttachments: boolean;
  readonly query: string;
  readonly needle: string;
  readonly sessionId: string;
  readonly kind: 'bot' | 'group';
  readonly title: string;
  readonly archived: boolean;
}): SessionSearchHitDto[] {
  const hits: SessionSearchHitDto[] = [];
  for (let i = input.messages.length - 1; i >= 0; i -= 1) {
    const msg = input.messages[i];
    if (!msg) continue;
    const cleanContent = input.stripAttachments
      ? stripAttachmentManifest(msg.content).cleanText
      : msg.content;
    if (!cleanContent.toLowerCase().includes(input.needle)) {
      continue;
    }
    hits.push({
      sessionId: input.sessionId,
      kind: input.kind,
      title: input.title,
      archived: input.archived,
      messageId: msg.id,
      role: msg.role,
      ...(msg.senderBotId ? { senderBotId: msg.senderBotId } : {}),
      snippet: buildSnippet(cleanContent, input.query),
      matchedAt: msg.createdAt,
    });
    if (hits.length >= MAX_HITS_PER_SESSION) {
      break;
    }
  }
  return hits;
}

/**
 * Two-stage transcript-derived message search across all of a user's active
 * and archived 1v1 Threads and Groups.
 */
export async function searchUserSessions(
  repository: BotsRepository,
  userId: string,
  rawQuery: string,
): Promise<SessionsSearchResult> {
  const query = rawQuery.trim();
  if (query.length === 0) {
    return { query: '', results: [], truncated: false };
  }

  const [bots, groups] = await Promise.all([
    repository.listBotRecordsByUserId(userId),
    repository.listGroupsByUserId(userId),
  ]);

  const botBySdkSessionId = new Map<string, BotRecord>();
  const targets: TranscriptSearchTarget[] = [];
  for (const bot of bots) {
    if (bot.sdkSessionId) {
      botBySdkSessionId.set(bot.sdkSessionId, bot);
      targets.push({ sessionId: bot.sdkSessionId, subpath: '' });
    }
  }
  const groupById = new Map(groups.map((g) => [g.id, g]));
  for (const group of groups) {
    targets.push({ sessionId: group.id, subpath: GROUP_MESSAGES_SUBPATH });
  }
  if (targets.length === 0) {
    return { query, results: [], truncated: false };
  }

  const candidates = await repository.findCandidateTranscriptSessions({
    targets,
    query,
    limit: MAX_CANDIDATE_SESSIONS,
  });

  const needle = query.toLowerCase();
  const allHits: SessionSearchHitDto[] = [];

  for (const candidate of candidates.sessions) {
    if (candidate.subpath === '') {
      const bot = botBySdkSessionId.get(candidate.sessionId);
      if (!bot) continue;
      const messages = await loadBotProjectedMessages(
        repository,
        candidate.sessionId,
      );
      allHits.push(
        ...collectNewestHits({
          messages,
          stripAttachments: false,
          query,
          needle,
          sessionId: bot.id,
          kind: 'bot',
          title: bot.name,
          archived: Boolean(bot.archivedAt),
        }),
      );
    } else if (candidate.subpath === GROUP_MESSAGES_SUBPATH) {
      const group = groupById.get(candidate.sessionId);
      if (!group) continue;
      const messages = await loadGroupMessages(repository, group.id);
      allHits.push(
        ...collectNewestHits({
          messages,
          stripAttachments: true,
          query,
          needle,
          sessionId: group.id,
          kind: 'group',
          title: group.name,
          archived: Boolean(group.archivedAt),
        }),
      );
    }
  }

  allHits.sort(compareHits);
  const truncated = candidates.truncated || allHits.length > MAX_TOTAL_HITS;
  return {
    query,
    results: allHits.slice(0, MAX_TOTAL_HITS),
    truncated,
  };
}

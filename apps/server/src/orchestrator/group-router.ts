import { query } from '@anthropic-ai/claude-agent-sdk';
import type {
  AttachmentDto,
  BotDto,
  ChatMessageDto,
  GroupDto,
} from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import { formatAttachmentSize } from '../attachments/multimodal-prompt.js';

export const DEFAULT_GROUP_ROUTER_TIMEOUT_MS = 3_000;
export const MAX_AUTO_GROUP_RESPONDERS = 2;
const RECENT_CONTEXT_LIMIT = 6;

export interface GroupResponderRoutingInput {
  readonly group: GroupDto;
  readonly members: readonly BotDto[];
  readonly recentMessages: readonly ChatMessageDto[];
  readonly userMessage: string;
  readonly attachments?: readonly AttachmentDto[];
  readonly signal?: AbortSignal;
}

/**
 * Selects which Bot(s) in a group should reply when the user did not
 * explicitly `@mention` any member.
 */
export interface GroupResponderRouter {
  selectResponders(
    input: GroupResponderRoutingInput,
  ): Promise<readonly string[]>;
}

/**
 * Deterministic fallback when routing times out, fails, or returns nothing:
 * prefer the most recent assistant speaker still in the group, else the first
 * member in group order.
 */
export function selectFallbackResponder(
  members: readonly BotDto[],
  recentMessages: readonly ChatMessageDto[],
): readonly BotDto[] {
  if (members.length === 0) {
    return [];
  }
  const memberById = new Map(members.map((bot) => [bot.id, bot]));
  for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
    const msg = recentMessages[i];
    if (msg?.role === 'assistant' && msg.senderBotId) {
      const lastSpeaker = memberById.get(msg.senderBotId);
      if (lastSpeaker) {
        return [lastSpeaker];
      }
    }
  }
  return [members[0]!];
}

/**
 * Extracts explicit `@BotName` mentions from raw message text, preserving the
 * order in which they appear and matching against group members.
 */
export function extractInlineMentionBotIds(
  content: string,
  members: readonly BotDto[],
): string[] {
  const lower = content.toLowerCase();
  const hits: Array<{ index: number; botId: string }> = [];
  for (const bot of members) {
    const needle = `@${bot.name.toLowerCase()}`;
    const idx = lower.indexOf(needle);
    if (idx !== -1) {
      hits.push({ index: idx, botId: bot.id });
    }
  }
  hits.sort((a, b) => a.index - b.index);
  return hits.map((h) => h.botId);
}

function dedupeValidBots(
  candidateIds: readonly string[],
  members: readonly BotDto[],
  limit?: number,
): BotDto[] {
  const memberById = new Map(members.map((bot) => [bot.id, bot]));
  const seen = new Set<string>();
  const resolved: BotDto[] = [];
  for (const id of candidateIds) {
    if (seen.has(id)) continue;
    const bot = memberById.get(id);
    if (!bot) continue;
    seen.add(id);
    resolved.push(bot);
    if (limit !== undefined && resolved.length >= limit) {
      break;
    }
  }
  return resolved;
}

/**
 * Resolves the ordered list of Bots that should respond to a group message.
 * Explicit `@mentions` (`mentionAll`, `mentionBotIds`, or inline `@Name`)
 * bypass the router entirely.
 */
export async function resolveGroupResponders(input: {
  group: GroupDto;
  members: readonly BotDto[];
  recentMessages: readonly ChatMessageDto[];
  userMessage: string;
  attachments?: readonly AttachmentDto[];
  mentionBotIds?: readonly string[];
  mentionAll?: boolean;
  router?: GroupResponderRouter;
  timeoutMs?: number;
  logger?: FastifyBaseLogger;
}): Promise<BotDto[]> {
  const { members, recentMessages, userMessage } = input;
  if (members.length === 0) {
    return [];
  }

  // 1. Explicit @all bypasses router.
  if (input.mentionAll) {
    return [...members];
  }

  // 2. Explicit structured @mentionBotIds bypasses router.
  if (input.mentionBotIds && input.mentionBotIds.length > 0) {
    const explicit = dedupeValidBots(input.mentionBotIds, members);
    if (explicit.length > 0) {
      return explicit;
    }
  }

  // 3. Inline @BotName mentions in text bypass router.
  const inlineIds = extractInlineMentionBotIds(userMessage, members);
  if (inlineIds.length > 0) {
    const explicit = dedupeValidBots(inlineIds, members);
    if (explicit.length > 0) {
      return explicit;
    }
  }

  // 4. Single-member group needs no routing.
  if (members.length === 1) {
    return [members[0]!];
  }

  // 5. Auto-route with strict timeout and deterministic fallback.
  if (!input.router) {
    return [...selectFallbackResponder(members, recentMessages)];
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_GROUP_ROUTER_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeoutPromise = new Promise<readonly string[]>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve([]);
      }, timeoutMs);
    });
    const routedIds = await Promise.race([
      input.router.selectResponders({
        group: input.group,
        members,
        recentMessages: recentMessages.slice(-RECENT_CONTEXT_LIMIT),
        userMessage,
        ...(input.attachments && input.attachments.length > 0
          ? { attachments: input.attachments }
          : {}),
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);
    const valid = dedupeValidBots(
      routedIds,
      members,
      MAX_AUTO_GROUP_RESPONDERS,
    );
    if (valid.length > 0) {
      return valid;
    }
  } catch (err) {
    input.logger?.warn(
      { err, groupId: input.group.id },
      'Group responder routing failed; falling back to default speaker',
    );
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }

  return [...selectFallbackResponder(members, recentMessages)];
}

export function parseRouterBotIdsJson(rawText: string): string[] {
  const trimmed = rawText.trim();
  const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return [];
  }
  try {
    const parsed = JSON.parse(jsonMatch[0]) as { botIds?: unknown };
    if (!Array.isArray(parsed.botIds)) {
      return [];
    }
    return parsed.botIds.filter((id): id is string => typeof id === 'string');
  } catch {
    return [];
  }
}

function summarizeRouterAttachments(
  attachments: readonly AttachmentDto[] | undefined,
): string {
  if (!attachments || attachments.length === 0) {
    return '';
  }
  const items = attachments.map(
    (a) => `${a.filename} (${a.mimeType}, ${formatAttachmentSize(a.sizeBytes)})`,
  );
  return `[Attachments: ${items.join(', ')}]`;
}

function buildRouterPrompt(input: GroupResponderRoutingInput): string {
  const memberLines = input.members.map(
    (bot) =>
      `- id: "${bot.id}", name: "${bot.name}", role: "${bot.description || 'General assistant'}"`,
  );
  const memberNameById = new Map(input.members.map((b) => [b.id, b.name]));
  const historyLines = input.recentMessages
    .slice(-RECENT_CONTEXT_LIMIT)
    .map((msg) => {
      const speaker =
        msg.role === 'user'
          ? 'User'
          : (memberNameById.get(msg.senderBotId ?? '') ?? 'Assistant');
      const snippet =
        msg.content.length > 240 ? `${msg.content.slice(0, 240)}…` : msg.content;
      const attSummary = summarizeRouterAttachments(msg.attachments);
      const body = [snippet, attSummary].filter(Boolean).join(' ');
      return `${speaker}: ${body}`;
    });

  const latestAttSummary = summarizeRouterAttachments(input.attachments);
  const latestBody = [input.userMessage, latestAttSummary]
    .filter(Boolean)
    .join(' ');

  return [
    `Group: "${input.group.name}"${input.group.description ? ` (${input.group.description})` : ''}`,
    'Members:',
    ...memberLines,
    ...(historyLines.length > 0
      ? ['', 'Recent conversation:', ...historyLines]
      : []),
    '',
    `Latest user message: ${latestBody}`,
    '',
    'Choose the single best Bot id to answer. Only choose 2 Bot ids if the request clearly spans two distinct specialties. Respond ONLY with JSON: {"botIds":["<id>"]}.',
  ].join('\n');
}

export class ClaudeSdkGroupResponderRouter implements GroupResponderRouter {
  constructor(private readonly model: string) {}

  async selectResponders(
    input: GroupResponderRoutingInput,
  ): Promise<readonly string[]> {
    if (!process.env.ANTHROPIC_API_KEY) {
      return [];
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    input.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const stream = query({
        prompt: buildRouterPrompt(input),
        options: {
          model: this.model,
          maxTurns: 1,
          persistSession: false,
          tools: [],
          abortController: controller,
          systemPrompt:
            'You are a strict JSON router for a multi-Bot group chat. Output only {"botIds":[...]} with 1 (or at most 2) member bot IDs.',
        },
      });
      let text = '';
      for await (const msg of stream) {
        if (controller.signal.aborted) {
          break;
        }
        if (msg.type === 'result' && msg.subtype === 'success') {
          text = msg.result;
        }
      }
      return parseRouterBotIdsJson(text);
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
    }
  }
}

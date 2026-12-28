import type {
  AttachmentDto,
  BotDto,
  ChatMessageDto,
  GroupDto,
} from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import { formatAttachmentsSummary } from '../attachments/multimodal-prompt.js';

export const DEFAULT_GROUP_ROUTER_TIMEOUT_MS = 8_000;
export const MAX_AUTO_GROUP_RESPONDERS = 2;
const RECENT_CONTEXT_LIMIT = 6;
const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
export const ANTHROPIC_API_VERSION = '2023-06-01';

export interface GroupResponderRoutingInput {
  readonly group: GroupDto;
  readonly members: readonly BotDto[];
  readonly recentMessages: readonly ChatMessageDto[];
  readonly userMessage: string;
  readonly attachments?: readonly AttachmentDto[];
  readonly connectorNamesById?: Readonly<Record<string, string>>;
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
 * Returns the explicitly addressed members for a Group message (`@all`,
 * `mentionBotIds`, or inline `@BotName`), or `null` when auto-routing applies.
 */
export function resolveExplicitAddressedGroupMembers(
  members: readonly BotDto[],
  content?: string,
  mentionBotIds?: readonly string[],
  mentionAll?: boolean,
): BotDto[] | null {
  if (mentionAll) {
    return [...members];
  }
  if (mentionBotIds && mentionBotIds.length > 0) {
    const explicit = dedupeValidBots(mentionBotIds, members);
    if (explicit.length > 0) {
      return explicit;
    }
  }
  if (content) {
    const inlineIds = extractInlineMentionBotIds(content, members);
    if (inlineIds.length > 0) {
      const explicit = dedupeValidBots(inlineIds, members);
      if (explicit.length > 0) {
        return explicit;
      }
    }
  }
  return null;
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
  connectorNamesById?: Readonly<Record<string, string>>;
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

  // 1-3. Explicit @all, structured @mentionBotIds, or inline @BotName bypass router.
  const explicit = resolveExplicitAddressedGroupMembers(
    members,
    userMessage,
    input.mentionBotIds,
    input.mentionAll,
  );
  if (explicit !== null) {
    return explicit;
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
        ...(input.connectorNamesById
          ? { connectorNamesById: input.connectorNamesById }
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

function formatMemberRoutingLine(
  bot: BotDto,
  connectorNamesById?: Readonly<Record<string, string>>,
): string {
  const capabilities: string[] = [];
  if (bot.executionEnabled) capabilities.push('execution');
  if (bot.webSearchEnabled) capabilities.push('web_search');
  const connectors = (bot.connectorIds ?? []).map(
    (id) => connectorNamesById?.[id] ?? id,
  );
  const parts = [
    `id: "${bot.id}"`,
    `name: "${bot.name}"`,
    `role: "${bot.description || 'General assistant'}"`,
    `capabilities: [${capabilities.join(', ') || 'none'}]`,
    `target: "${bot.targetPreference}"`,
    `connectors: [${connectors.join(', ') || 'none'}]`,
  ];
  return `- ${parts.join(', ')}`;
}

function buildRouterPrompt(input: GroupResponderRoutingInput): string {
  const memberLines = input.members.map((bot) =>
    formatMemberRoutingLine(bot, input.connectorNamesById),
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
      const attSummary = formatAttachmentsSummary(msg.attachments);
      const body = [snippet, attSummary].filter(Boolean).join(' ');
      return `${speaker}: ${body}`;
    });

  const latestAttSummary = formatAttachmentsSummary(input.attachments);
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

export function resolveMessagesEndpoint(baseUrl?: string): string {
  const normalized = (baseUrl?.trim() || DEFAULT_ANTHROPIC_BASE_URL).replace(
    /\/+$/,
    '',
  );
  if (normalized.endsWith('/v1/messages')) {
    return normalized;
  }
  if (normalized.endsWith('/v1')) {
    return `${normalized}/messages`;
  }
  return `${normalized}/v1/messages`;
}

export function extractAnthropicText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') {
    return '';
  }
  const content = (payload as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .filter(
      (block): block is { type: string; text: string } =>
        Boolean(block) &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string',
    )
    .map((block) => block.text)
    .join('\n');
}

export interface AnthropicHttpGroupResponderRouterOptions {
  readonly model: string;
  readonly apiKey?: string;
  readonly authToken?: string;
  readonly baseUrl?: string;
  readonly fetchFn?: typeof globalThis.fetch;
}

export class AnthropicHttpGroupResponderRouter implements GroupResponderRouter {
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly authToken?: string;
  private readonly endpoint: string;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(options: AnthropicHttpGroupResponderRouterOptions) {
    this.model = options.model;
    this.apiKey = options.apiKey?.trim() || undefined;
    this.authToken = options.authToken?.trim() || undefined;
    this.endpoint = resolveMessagesEndpoint(options.baseUrl);
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  async selectResponders(
    input: GroupResponderRoutingInput,
  ): Promise<readonly string[]> {
    if (!this.apiKey && !this.authToken) {
      return [];
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': ANTHROPIC_API_VERSION,
    };
    if (this.apiKey) {
      headers['x-api-key'] = this.apiKey;
    } else if (this.authToken) {
      headers['authorization'] = this.authToken.startsWith('Bearer ')
        ? this.authToken
        : `Bearer ${this.authToken}`;
    }

    const response = await this.fetchFn(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.model,
        max_tokens: 128,
        temperature: 0,
        system:
          'You are a strict JSON router for a multi-Bot group chat. Output only {"botIds":[...]} with 1 (or at most 2) member bot IDs.',
        messages: [{ role: 'user', content: buildRouterPrompt(input) }],
      }),
      signal: input.signal,
    });
    if (!response.ok) {
      throw new Error(
        `Group router HTTP ${response.status} ${response.statusText}`.trim(),
      );
    }
    const json: unknown = await response.json();
    return parseRouterBotIdsJson(extractAnthropicText(json));
  }
}

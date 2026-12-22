import type { BotDto, ChatMessageDto, GroupDto } from '@bots/protocol';

export type CreatedSessionJumpTarget =
  | { readonly kind: 'bot'; readonly bot: BotDto }
  | { readonly kind: 'group'; readonly group: GroupDto };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseToolOutput(output: unknown): Record<string, unknown> | null {
  if (isRecord(output)) {
    return output;
  }
  if (typeof output === 'string') {
    try {
      const parsed: unknown = JSON.parse(output);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function isCreateBotTool(name: string): boolean {
  return name === 'create_bot' || name === 'mcp__self_config__create_bot';
}

function isCreateGroupTool(name: string): boolean {
  return name === 'create_group' || name === 'mcp__self_config__create_group';
}

/**
 * Extracts created Bot / Group jump targets from completed conversational
 * Self-Configuration tool calls attached to an assistant message.
 */
export function extractCreatedSessionJumps(
  message: ChatMessageDto,
  bots: readonly BotDto[],
  groups: readonly GroupDto[],
): CreatedSessionJumpTarget[] {
  if (message.role !== 'assistant' || !message.toolCalls?.length) {
    return [];
  }
  const botById = new Map(bots.map((b) => [b.id, b] as const));
  const groupById = new Map(groups.map((g) => [g.id, g] as const));
  const seen = new Set<string>();
  const targets: CreatedSessionJumpTarget[] = [];

  for (const tc of message.toolCalls) {
    if (tc.status !== 'completed' || tc.isError) continue;
    const parsed = parseToolOutput(tc.output);
    if (!parsed || parsed.ok !== true || !isRecord(parsed.data)) continue;

    if (isCreateBotTool(tc.name) && isRecord(parsed.data.bot)) {
      const id = parsed.data.bot.id;
      if (typeof id === 'string' && !seen.has(id)) {
        const liveBot = botById.get(id);
        if (liveBot) {
          seen.add(id);
          targets.push({ kind: 'bot', bot: liveBot });
        }
      }
    } else if (isCreateGroupTool(tc.name) && isRecord(parsed.data.group)) {
      const id = parsed.data.group.id;
      if (typeof id === 'string' && !seen.has(id)) {
        const liveGroup = groupById.get(id);
        if (liveGroup) {
          seen.add(id);
          targets.push({ kind: 'group', group: liveGroup });
        }
      }
    }
  }
  return targets;
}

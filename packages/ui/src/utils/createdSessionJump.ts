import {
  parseSelfConfigCreatedEntity,
  type BotDto,
  type ChatMessageDto,
  type GroupDto,
} from '@bots/protocol';

export type CreatedSessionJumpTarget =
  | { readonly kind: 'bot'; readonly bot: BotDto }
  | { readonly kind: 'group'; readonly group: GroupDto };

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
    const created = parseSelfConfigCreatedEntity(tc.name, tc.output);
    if (!created || seen.has(created.id)) continue;

    if (created.kind === 'bot') {
      const liveBot = botById.get(created.id);
      if (liveBot) {
        seen.add(created.id);
        targets.push({ kind: 'bot', bot: liveBot });
      }
    } else {
      const liveGroup = groupById.get(created.id);
      if (liveGroup) {
        seen.add(created.id);
        targets.push({ kind: 'group', group: liveGroup });
      }
    }
  }
  return targets;
}

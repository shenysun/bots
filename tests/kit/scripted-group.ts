import type { BuildServerOptions } from '@bots/server/testing';

const GROUP_PROMPT_PREFIX = 'Recent group conversation (for shared context):\n';
const GROUP_PROMPT_SEPARATOR =
  '\n\nRespond to the latest user message above as yourself:\n';
const MAX_SCRIPTED_GROUP_RESPONDERS = 2;

export type ScriptedGroupResponderRouterContract = NonNullable<
  BuildServerOptions['groupResponderRouter']
>;
export type ScriptedGroupResponderRoutingInput = Parameters<
  ScriptedGroupResponderRouterContract['selectResponders']
>[0];

export interface UnwrappedGroupTurnPrompt {
  readonly latestMessage: string;
  readonly priorSpeakers: readonly string[];
  readonly isWrapped: boolean;
}

export function unwrapGroupTurnPrompt(
  userMessage: string,
  currentBotName?: string,
): UnwrappedGroupTurnPrompt {
  if (!userMessage.startsWith(GROUP_PROMPT_PREFIX)) {
    return {
      latestMessage: userMessage.trim(),
      priorSpeakers: [],
      isWrapped: false,
    };
  }

  const separatorIdx = userMessage.lastIndexOf(GROUP_PROMPT_SEPARATOR);
  if (separatorIdx < GROUP_PROMPT_PREFIX.length) {
    return {
      latestMessage: userMessage.trim(),
      priorSpeakers: [],
      isWrapped: false,
    };
  }

  const transcriptSection = userMessage.slice(
    GROUP_PROMPT_PREFIX.length,
    separatorIdx,
  );
  const latestMessage = userMessage
    .slice(separatorIdx + GROUP_PROMPT_SEPARATOR.length)
    .trim();

  const seen = new Set<string>();
  const priorSpeakers: string[] = [];
  for (const line of transcriptSection.split('\n')) {
    const match = /^\[([^\]]+)\]:/.exec(line);
    const speaker = match?.[1]?.trim();
    if (
      !speaker ||
      speaker === 'User' ||
      speaker === currentBotName ||
      seen.has(speaker)
    ) {
      continue;
    }
    seen.add(speaker);
    priorSpeakers.push(speaker);
  }

  return {
    latestMessage,
    priorSpeakers,
    isWrapped: true,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class ScriptedGroupResponderRouter
  implements ScriptedGroupResponderRouterContract
{
  async selectResponders(
    input: ScriptedGroupResponderRoutingInput,
  ): Promise<readonly string[]> {
    const hits: Array<{ readonly index: number; readonly botId: string }> = [];
    for (const bot of input.members) {
      const name = bot.name.trim();
      if (!name) {
        continue;
      }
      const pattern = new RegExp(
        `(?<![@\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`,
        'iu',
      );
      const match = pattern.exec(input.userMessage);
      if (match) {
        hits.push({ index: match.index, botId: bot.id });
      }
    }
    hits.sort((a, b) => a.index - b.index);
    return hits
      .slice(0, MAX_SCRIPTED_GROUP_RESPONDERS)
      .map((hit) => hit.botId);
  }
}

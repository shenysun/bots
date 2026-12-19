import type { MemoryDto } from '@bots/protocol';
import type { ServerEnv } from '../config/env.js';
import {
  DisabledMemoryProvider,
  InMemoryMemoryProvider,
} from './in-memory-provider.js';
import { Mem0CloudMemoryProvider } from './mem0-cloud-provider.js';
import type { MemoryProvider } from './types.js';

export const USER_MEMORY_PROMPT_MAX_ITEMS = 10;
export const USER_MEMORY_PROMPT_MAX_CHARS = 4_000;
export const BOT_MEMORY_PROMPT_MAX_ITEMS = 10;
export const BOT_MEMORY_PROMPT_MAX_CHARS = 4_000;
export const MEMORY_RECALL_TIMEOUT_MS = 1_500;

export function createMemoryProviderFromEnv(env: ServerEnv): MemoryProvider {
  if (env.MEMORY_PROVIDER === 'disabled') {
    return new DisabledMemoryProvider();
  }
  if (env.MEMORY_PROVIDER === 'mem0_cloud') {
    if (!env.MEM0_API_KEY) {
      throw new Error(
        'MEM0_API_KEY is required when MEMORY_PROVIDER is set to "mem0_cloud"',
      );
    }
    return new Mem0CloudMemoryProvider({
      apiKey: env.MEM0_API_KEY,
      host: env.MEM0_HOST,
    });
  }
  if (env.MEMORY_PROVIDER === 'auto' && env.MEM0_API_KEY) {
    return new Mem0CloudMemoryProvider({
      apiKey: env.MEM0_API_KEY,
      host: env.MEM0_HOST,
    });
  }
  return new InMemoryMemoryProvider();
}

function formatMemorySection(
  heading: string,
  memories: readonly MemoryDto[],
  maxItems: number,
  maxChars: number,
): string | null {
  if (memories.length === 0) {
    return null;
  }
  const lines: string[] = [heading];
  let usedChars = 0;
  let included = 0;

  for (const item of memories) {
    if (included >= maxItems) {
      break;
    }
    const clean = item.content.replace(/\s+/g, ' ').trim();
    if (!clean) {
      continue;
    }
    const tag =
      item.categories && item.categories.length > 0
        ? `[${item.categories[0]}] `
        : '';
    const line = `- ${tag}${clean}`;
    if (included > 0 && usedChars + line.length + 1 > maxChars) {
      break;
    }
    lines.push(line);
    usedChars += line.length + 1;
    included += 1;
  }

  if (included === 0) {
    return null;
  }

  const omitted = memories.length - included;
  if (omitted > 0) {
    lines.push(
      `... (${omitted} more memories omitted; call \`memory_search\` to query all.)`,
    );
  }
  return lines.join('\n');
}

export interface RecalledMemoriesContext {
  readonly userMemories: readonly MemoryDto[];
  readonly botMemories: readonly MemoryDto[];
}

export function buildRecalledMemoriesPromptSection(
  recalled?: RecalledMemoriesContext,
): string | null {
  if (!recalled) {
    return null;
  }
  const sections = [
    formatMemorySection(
      '# Recalled User Memory (Shared Across Your Bots)',
      recalled.userMemories,
      USER_MEMORY_PROMPT_MAX_ITEMS,
      USER_MEMORY_PROMPT_MAX_CHARS,
    ),
    formatMemorySection(
      '# Recalled Bot Memory (Private to This Bot)',
      recalled.botMemories,
      BOT_MEMORY_PROMPT_MAX_ITEMS,
      BOT_MEMORY_PROMPT_MAX_CHARS,
    ),
  ].filter((section): section is string => section !== null);

  return sections.length > 0 ? sections.join('\n\n') : null;
}

export async function recallTurnMemoriesWithTimeout(
  provider: MemoryProvider | undefined,
  input: {
    readonly userId: string;
    readonly botId: string;
    readonly query: string;
    readonly timeoutMs?: number;
  },
): Promise<RecalledMemoriesContext> {
  if (!provider || provider.kind === 'disabled') {
    return { userMemories: [], botMemories: [] };
  }
  const timeoutMs = input.timeoutMs ?? MEMORY_RECALL_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<RecalledMemoriesContext>((resolve) => {
    timer = setTimeout(
      () => resolve({ userMemories: [], botMemories: [] }),
      timeoutMs,
    );
    timer.unref?.();
  });

  const searchPromise = Promise.all([
    provider
      .search(
        { userId: input.userId, scope: 'user' },
        input.query,
        { limit: USER_MEMORY_PROMPT_MAX_ITEMS },
      )
      .catch(() => []),
    provider
      .search(
        { userId: input.userId, scope: 'bot', botId: input.botId },
        input.query,
        { limit: BOT_MEMORY_PROMPT_MAX_ITEMS },
      )
      .catch(() => []),
  ]).then(([userMemories, botMemories]) => ({ userMemories, botMemories }));

  try {
    return await Promise.race([searchPromise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

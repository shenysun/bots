import type { MemoryDto, MemoryScope } from '@bots/protocol';

export interface MemoryScopeTarget {
  readonly userId: string;
  readonly scope: MemoryScope;
  readonly botId?: string;
}

export interface MemoryTurnMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface MemoryProvider {
  readonly kind: 'mem0_cloud' | 'in_memory' | 'disabled';

  list(
    target: MemoryScopeTarget,
    options?: { limit?: number },
  ): Promise<MemoryDto[]>;

  search(
    target: MemoryScopeTarget,
    query: string,
    options?: { limit?: number },
  ): Promise<MemoryDto[]>;

  /** Explicit direct memory write (e.g. user said "remember X"). */
  save(
    target: MemoryScopeTarget,
    content: string,
    options?: { category?: string },
  ): Promise<MemoryDto[]>;

  /** Automatic post-turn fact extraction & reconciliation. */
  extractFromTurn(
    target: MemoryScopeTarget,
    messages: readonly MemoryTurnMessage[],
  ): Promise<MemoryDto[]>;

  update(
    target: MemoryScopeTarget,
    memoryId: string,
    content: string,
  ): Promise<MemoryDto | null>;

  delete(target: MemoryScopeTarget, memoryId: string): Promise<boolean>;

  clearBotMemories(userId: string, botId: string): Promise<void>;
}

export function resolveBotAgentKey(userId: string, botId: string): string {
  return `bot:${userId}:${botId}`;
}

export function assertValidScopeTarget(target: MemoryScopeTarget): {
  readonly userId: string;
  readonly scope: MemoryScope;
  readonly botId: string | null;
} {
  if (target.scope === 'bot') {
    if (!target.botId) {
      throw new Error('botId is required when memory scope is "bot"');
    }
    return {
      userId: target.userId,
      scope: 'bot',
      botId: target.botId,
    };
  }
  return {
    userId: target.userId,
    scope: 'user',
    botId: null,
  };
}

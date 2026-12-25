import type { MemoryDto } from '@bots/protocol';
import {
  MemoryClient,
  MemoryNotFoundError,
  type AddMemoryOptions,
  type DeleteAllMemoryOptions,
  type GetAllMemoryOptions,
  type Memory as Mem0Memory,
  type Message as Mem0Message,
  type SearchMemoryOptions,
} from 'mem0ai';
import {
  assertValidScopeTarget,
  resolveBotAgentKey,
  type MemoryProvider,
  type MemoryScopeTarget,
  type MemoryTurnMessage,
} from './types.js';

export interface Mem0CloudClientLike {
  add(
    messages: Array<Mem0Message>,
    options?: AddMemoryOptions & Record<string, unknown>,
  ): Promise<Array<Mem0Memory>>;
  get(memoryId: string): Promise<Mem0Memory | null | undefined>;
  getAll(options?: GetAllMemoryOptions): Promise<{ results: Array<Mem0Memory> }>;
  search(
    query: string,
    options?: SearchMemoryOptions,
  ): Promise<{ results: Array<Mem0Memory> }>;
  update(
    memoryId: string,
    data: { text?: string; metadata?: Record<string, unknown> },
  ): Promise<
    Array<Mem0Memory> | Mem0Memory | { message?: string } | null | undefined
  >;
  delete(memoryId: string): Promise<{ message: string }>;
  deleteAll(options?: DeleteAllMemoryOptions): Promise<{ message: string }>;
}

export interface Mem0CloudMemoryProviderOptions {
  readonly apiKey: string;
  readonly host?: string;
  readonly client?: Mem0CloudClientLike;
}

function toIsoString(value: Date | string | undefined, fallback: string): string {
  if (!value) {
    return fallback;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? fallback : value.toISOString();
  }
  return value;
}

function extractMemoryText(raw: Mem0Memory): string {
  const direct = typeof raw.memory === 'string' ? raw.memory.trim() : '';
  if (direct) {
    return direct;
  }
  const nested =
    typeof raw.data?.memory === 'string' ? raw.data.memory.trim() : '';
  return nested;
}

function toMemoryDto(
  raw: Mem0Memory,
  scope: 'user' | 'bot',
  botId: string | null,
): MemoryDto | null {
  const content = extractMemoryText(raw);
  if (!raw.id || !content) {
    return null;
  }
  const now = new Date().toISOString();
  const createdAt = toIsoString(raw.createdAt, now);
  const updatedAt = toIsoString(raw.updatedAt, createdAt);
  const categories = Array.isArray(raw.categories)
    ? raw.categories.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
    : [];
  return {
    id: raw.id,
    scope,
    botId,
    content,
    ...(categories.length > 0 ? { categories } : {}),
    createdAt,
    updatedAt,
  };
}

function toScopeFilters(target: {
  readonly userId: string;
  readonly scope: 'user' | 'bot';
  readonly botId: string | null;
}): Record<string, string> {
  if (target.scope === 'bot' && target.botId) {
    return { agent_id: resolveBotAgentKey(target.userId, target.botId) };
  }
  return { user_id: target.userId };
}

function toScopeEntityOptions(target: {
  readonly userId: string;
  readonly scope: 'user' | 'bot';
  readonly botId: string | null;
}): { userId?: string; agentId?: string } {
  if (target.scope === 'bot' && target.botId) {
    return { agentId: resolveBotAgentKey(target.userId, target.botId) };
  }
  return { userId: target.userId };
}

function ownsMemory(
  raw: Mem0Memory,
  target: {
    readonly userId: string;
    readonly scope: 'user' | 'bot';
    readonly botId: string | null;
  },
): boolean {
  if (target.scope === 'bot' && target.botId) {
    return raw.agentId === resolveBotAgentKey(target.userId, target.botId);
  }
  return raw.userId === target.userId && !raw.agentId;
}

export class Mem0CloudMemoryProvider implements MemoryProvider {
  readonly kind = 'mem0_cloud' as const;
  private readonly client: Mem0CloudClientLike;

  constructor(options: Mem0CloudMemoryProviderOptions) {
    this.client =
      options.client ??
      new MemoryClient({
        apiKey: options.apiKey,
        ...(options.host ? { host: options.host } : {}),
      });
  }

  async list(
    target: MemoryScopeTarget,
    options?: { limit?: number },
  ): Promise<MemoryDto[]> {
    const resolved = assertValidScopeTarget(target);
    const pageSize = Math.min(200, Math.max(1, options?.limit ?? 100));
    const response = await this.client.getAll({
      filters: toScopeFilters(resolved),
      page: 1,
      pageSize,
    });
    const rows = Array.isArray(response?.results) ? response.results : [];
    return rows
      .map((item) => toMemoryDto(item, resolved.scope, resolved.botId))
      .filter((dto): dto is MemoryDto => dto !== null);
  }

  async search(
    target: MemoryScopeTarget,
    query: string,
    options?: { limit?: number },
  ): Promise<MemoryDto[]> {
    const resolved = assertValidScopeTarget(target);
    const trimmed = query.trim();
    if (!trimmed) {
      return this.list(target, options);
    }
    const topK = Math.min(50, Math.max(1, options?.limit ?? 10));
    const response = await this.client.search(trimmed, {
      filters: toScopeFilters(resolved),
      topK,
    });
    const rows = Array.isArray(response?.results) ? response.results : [];
    return rows
      .map((item) => toMemoryDto(item, resolved.scope, resolved.botId))
      .filter((dto): dto is MemoryDto => dto !== null);
  }

  async save(
    target: MemoryScopeTarget,
    content: string,
    options?: { category?: string },
  ): Promise<MemoryDto[]> {
    const resolved = assertValidScopeTarget(target);
    const trimmed = content.trim();
    if (!trimmed) {
      return [];
    }
    const results = await this.client.add(
      [{ role: 'user', content: trimmed }],
      {
        ...toScopeEntityOptions(resolved),
        infer: false,
        metadata: {
          scope: resolved.scope,
          ...(resolved.botId ? { botId: resolved.botId } : {}),
          ...(options?.category ? { category: options.category } : {}),
        },
      },
    );
    const rows = Array.isArray(results) ? results : [];
    return rows
      .map((item) => toMemoryDto(item, resolved.scope, resolved.botId))
      .filter((dto): dto is MemoryDto => dto !== null);
  }

  async extractFromTurn(
    target: MemoryScopeTarget,
    messages: readonly MemoryTurnMessage[],
  ): Promise<MemoryDto[]> {
    const resolved = assertValidScopeTarget(target);
    const nonEmpty: Mem0Message[] = messages
      .map((m) => ({ role: m.role, content: m.content.trim() }))
      .filter((m) => m.content.length > 0);
    if (nonEmpty.length === 0) {
      return [];
    }
    const results = await this.client.add(nonEmpty, {
      ...toScopeEntityOptions(resolved),
      infer: true,
      metadata: {
        scope: resolved.scope,
        ...(resolved.botId ? { botId: resolved.botId } : {}),
      },
    });
    const rows = Array.isArray(results) ? results : [];
    return rows
      .map((item) => toMemoryDto(item, resolved.scope, resolved.botId))
      .filter((dto): dto is MemoryDto => dto !== null);
  }

  private async findOwnedMemory(
    resolved: {
      readonly userId: string;
      readonly scope: 'user' | 'bot';
      readonly botId: string | null;
    },
    memoryId: string,
  ): Promise<Mem0Memory | null> {
    let existing: Mem0Memory | null | undefined;
    try {
      existing = await this.client.get(memoryId);
    } catch (err) {
      if (err instanceof MemoryNotFoundError) {
        return null;
      }
      throw err;
    }
    if (!existing || !ownsMemory(existing, resolved)) {
      return null;
    }
    return existing;
  }

  async update(
    target: MemoryScopeTarget,
    memoryId: string,
    content: string,
  ): Promise<MemoryDto | null> {
    const resolved = assertValidScopeTarget(target);
    const trimmed = content.trim();
    if (!trimmed) {
      return null;
    }
    const existing = await this.findOwnedMemory(resolved, memoryId);
    if (!existing) {
      return null;
    }
    let response:
      | Array<Mem0Memory>
      | Mem0Memory
      | { message?: string }
      | null
      | undefined;
    try {
      response = await this.client.update(memoryId, { text: trimmed });
    } catch (err) {
      if (err instanceof MemoryNotFoundError) {
        return null;
      }
      throw err;
    }
    const now = new Date().toISOString();
    const existingCategories = Array.isArray(existing.categories)
      ? existing.categories.filter(
          (item): item is string =>
            typeof item === 'string' && item.trim().length > 0,
        )
      : [];
    const candidate = Array.isArray(response)
      ? (response.find((item) => item && item.id === memoryId) ?? response[0])
      : response && typeof response === 'object' && 'id' in response
        ? response
        : undefined;
    if (candidate) {
      const parsed = toMemoryDto(candidate, resolved.scope, resolved.botId);
      if (parsed) {
        return {
          ...parsed,
          ...(!candidate.createdAt && existing.createdAt
            ? { createdAt: toIsoString(existing.createdAt, parsed.createdAt) }
            : {}),
          ...(!candidate.categories && existingCategories.length > 0
            ? { categories: existingCategories }
            : {}),
        };
      }
    }
    return {
      id: existing.id || memoryId,
      scope: resolved.scope,
      botId: resolved.botId,
      content: trimmed,
      ...(existingCategories.length > 0 ? { categories: existingCategories } : {}),
      createdAt: toIsoString(existing.createdAt, now),
      updatedAt: now,
    };
  }

  async delete(target: MemoryScopeTarget, memoryId: string): Promise<boolean> {
    const resolved = assertValidScopeTarget(target);
    const existing = await this.findOwnedMemory(resolved, memoryId);
    if (!existing) {
      return false;
    }
    await this.client.delete(memoryId);
    return true;
  }

  async clearBotMemories(userId: string, botId: string): Promise<void> {
    await this.client.deleteAll({
      agentId: resolveBotAgentKey(userId, botId),
    });
  }
}

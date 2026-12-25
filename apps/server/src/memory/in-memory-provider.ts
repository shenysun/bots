import { randomUUID } from 'node:crypto';
import type { MemoryDto } from '@bots/protocol';
import {
  assertValidScopeTarget,
  type MemoryProvider,
  type MemoryScopeTarget,
  type MemoryTurnMessage,
} from './types.js';

interface StoredMemory extends MemoryDto {
  readonly userId: string;
}

function toDto(record: StoredMemory): MemoryDto {
  const { userId: _userId, ...dto } = record;
  return {
    ...dto,
    ...(dto.categories ? { categories: [...dto.categories] } : {}),
  };
}

function matchesTarget(
  record: StoredMemory,
  target: { readonly userId: string; readonly scope: 'user' | 'bot'; readonly botId: string | null },
): boolean {
  return (
    record.userId === target.userId &&
    record.scope === target.scope &&
    record.botId === target.botId
  );
}

/**
 * Deterministic in-memory provider used for unit tests and local `dev:memory`
 * runs when no external Mem0 API key is configured.
 */
export class InMemoryMemoryProvider implements MemoryProvider {
  readonly kind = 'in_memory' as const;
  private readonly records = new Map<string, StoredMemory>();

  async list(
    target: MemoryScopeTarget,
    options?: { limit?: number },
  ): Promise<MemoryDto[]> {
    const resolved = assertValidScopeTarget(target);
    const limit = Math.max(1, options?.limit ?? 100);
    return [...this.records.values()]
      .filter((r) => matchesTarget(r, resolved))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map(toDto);
  }

  async search(
    target: MemoryScopeTarget,
    query: string,
    options?: { limit?: number },
  ): Promise<MemoryDto[]> {
    const resolved = assertValidScopeTarget(target);
    const limit = Math.max(1, options?.limit ?? 10);
    const normalized = query.trim().toLowerCase();
    const scoped = [...this.records.values()].filter((r) =>
      matchesTarget(r, resolved),
    );
    if (!normalized) {
      return scoped
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map(toDto);
    }
    const tokens = normalized.split(/\s+/).filter(Boolean);
    const scored = scoped
      .map((record) => {
        const haystack = [
          record.content,
          ...(record.categories ?? []),
        ]
          .join(' ')
          .toLowerCase();
        if (haystack.includes(normalized)) {
          return { record, score: tokens.length + 1 };
        }
        const hits = tokens.filter((t) => haystack.includes(t)).length;
        return { record, score: hits };
      })
      .filter((item) => item.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.record.updatedAt.localeCompare(a.record.updatedAt),
      );
    return scored.slice(0, limit).map((item) => toDto(item.record));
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
    const now = new Date().toISOString();
    const existing = [...this.records.values()].find(
      (r) => matchesTarget(r, resolved) && r.content === trimmed,
    );
    if (existing) {
      const updated: StoredMemory = {
        ...existing,
        ...(options?.category ? { categories: [options.category] } : {}),
        updatedAt: now,
      };
      this.records.set(existing.id, updated);
      return [toDto(updated)];
    }
    const created: StoredMemory = {
      id: randomUUID(),
      userId: resolved.userId,
      scope: resolved.scope,
      botId: resolved.botId,
      content: trimmed,
      ...(options?.category ? { categories: [options.category] } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(created.id, created);
    return [toDto(created)];
  }

  async extractFromTurn(
    _target: MemoryScopeTarget,
    _messages: readonly MemoryTurnMessage[],
  ): Promise<MemoryDto[]> {
    // No LLM extraction in local in-memory mode; explicit memory_save handles writes.
    return [];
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
    const existing = this.records.get(memoryId);
    if (!existing || !matchesTarget(existing, resolved)) {
      return null;
    }
    const updated: StoredMemory = {
      ...existing,
      content: trimmed,
      updatedAt: new Date().toISOString(),
    };
    this.records.set(memoryId, updated);
    return toDto(updated);
  }

  async delete(target: MemoryScopeTarget, memoryId: string): Promise<boolean> {
    const resolved = assertValidScopeTarget(target);
    const existing = this.records.get(memoryId);
    if (!existing || !matchesTarget(existing, resolved)) {
      return false;
    }
    this.records.delete(memoryId);
    return true;
  }

  async clearBotMemories(userId: string, botId: string): Promise<void> {
    for (const [id, record] of this.records.entries()) {
      if (
        record.userId === userId &&
        record.scope === 'bot' &&
        record.botId === botId
      ) {
        this.records.delete(id);
      }
    }
  }
}

export class DisabledMemoryProvider implements MemoryProvider {
  readonly kind = 'disabled' as const;

  async list(): Promise<MemoryDto[]> {
    return [];
  }
  async search(): Promise<MemoryDto[]> {
    return [];
  }
  async save(): Promise<MemoryDto[]> {
    return [];
  }
  async extractFromTurn(): Promise<MemoryDto[]> {
    return [];
  }
  async update(
    _target: MemoryScopeTarget,
    _memoryId: string,
    _content: string,
  ): Promise<MemoryDto | null> {
    return null;
  }
  async delete(): Promise<boolean> {
    return false;
  }
  async clearBotMemories(): Promise<void> {
    return;
  }
}

import { randomUUID } from 'node:crypto';
import type { ExecutionSecretDto } from '@bots/protocol';
import {
  DuplicateSecretNameError,
  SecretNotFoundError,
  type CreateExecutionSecretInput,
  type DeleteExecutionSecretResult,
  type ExecutionSecretRecord,
  type UpdateExecutionSecretPatch,
} from './secret-types.js';

function toDto(record: ExecutionSecretRecord): ExecutionSecretDto {
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    targetScope: record.targetScope,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function cloneRecord(record: ExecutionSecretRecord): ExecutionSecretRecord {
  return { ...record };
}

export class InMemorySecretStore {
  private readonly secretsById = new Map<string, ExecutionSecretRecord>();
  private readonly botSecretIds = new Map<string, string[]>();

  constructor(
    private readonly isActiveBotForUser: (
      botId: string,
      userId: string,
    ) => boolean,
  ) {}

  listByUserId(userId: string): ExecutionSecretDto[] {
    const result: ExecutionSecretDto[] = [];
    for (const item of this.secretsById.values()) {
      if (item.userId === userId) {
        result.push(toDto(item));
      }
    }
    return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  listByIds(userId: string, secretIds: readonly string[]): ExecutionSecretDto[] {
    return this.listRecordsByIds(userId, secretIds).map(toDto);
  }

  listRecordsByIds(
    userId: string,
    secretIds: readonly string[],
  ): ExecutionSecretRecord[] {
    if (secretIds.length === 0) {
      return [];
    }
    const wanted = new Set(secretIds);
    const result: ExecutionSecretRecord[] = [];
    for (const item of this.secretsById.values()) {
      if (item.userId === userId && wanted.has(item.id)) {
        result.push(cloneRecord(item));
      }
    }
    return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  findByIdForUser(
    secretId: string,
    userId: string,
  ): ExecutionSecretDto | null {
    const item = this.secretsById.get(secretId);
    if (!item || item.userId !== userId) {
      return null;
    }
    return toDto(item);
  }

  create(input: CreateExecutionSecretInput): ExecutionSecretDto {
    for (const existing of this.secretsById.values()) {
      if (existing.userId === input.userId && existing.name === input.name) {
        throw new DuplicateSecretNameError(input.name);
      }
    }

    const nowIso = new Date().toISOString();
    const stored: ExecutionSecretRecord = {
      id: randomUUID(),
      userId: input.userId,
      name: input.name,
      description: input.description ?? '',
      encryptedValue: input.encryptedValue,
      targetScope: input.targetScope ?? 'both',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.secretsById.set(stored.id, stored);
    return toDto(stored);
  }

  update(
    secretId: string,
    userId: string,
    patch: UpdateExecutionSecretPatch,
  ): ExecutionSecretDto | null {
    const existing = this.secretsById.get(secretId);
    if (!existing || existing.userId !== userId) {
      return null;
    }

    if (patch.name !== undefined && patch.name !== existing.name) {
      for (const other of this.secretsById.values()) {
        if (
          other.id !== secretId &&
          other.userId === userId &&
          other.name === patch.name
        ) {
          throw new DuplicateSecretNameError(patch.name);
        }
      }
    }

    const prevMs = Date.parse(existing.updatedAt);
    const nextMs = Number.isNaN(prevMs)
      ? Date.now()
      : Math.max(Date.now(), prevMs + 1);
    const updated: ExecutionSecretRecord = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined
        ? { description: patch.description }
        : {}),
      ...(patch.encryptedValue !== undefined
        ? { encryptedValue: patch.encryptedValue }
        : {}),
      ...(patch.targetScope !== undefined
        ? { targetScope: patch.targetScope }
        : {}),
      updatedAt: new Date(nextMs).toISOString(),
    };
    this.secretsById.set(secretId, updated);
    return toDto(updated);
  }

  delete(secretId: string, userId: string): DeleteExecutionSecretResult {
    const existing = this.secretsById.get(secretId);
    if (!existing || existing.userId !== userId) {
      return { deleted: false, affectedBotIds: [] };
    }

    const affectedBotIds: string[] = [];
    for (const [botId, ids] of this.botSecretIds.entries()) {
      if (ids.includes(secretId)) {
        if (this.isActiveBotForUser(botId, userId)) {
          affectedBotIds.push(botId);
        }
        const remaining = ids.filter((id) => id !== secretId);
        if (remaining.length === 0) {
          this.botSecretIds.delete(botId);
        } else {
          this.botSecretIds.set(botId, remaining);
        }
      }
    }

    this.secretsById.delete(secretId);
    return { deleted: true, affectedBotIds };
  }

  getBotSecretIds(botId: string): string[] {
    return [...(this.botSecretIds.get(botId) ?? [])];
  }

  clearBotSecrets(botId: string): void {
    this.botSecretIds.delete(botId);
  }

  listBotIdsBySecretId(userId: string, secretId: string): string[] {
    const result: string[] = [];
    for (const [botId, ids] of this.botSecretIds.entries()) {
      if (ids.includes(secretId) && this.isActiveBotForUser(botId, userId)) {
        result.push(botId);
      }
    }
    return result;
  }

  validateOwnedSecretIds(
    userId: string,
    secretIds: readonly string[],
  ): string[] {
    const deduped = Array.from(new Set(secretIds));
    const missing: string[] = [];
    for (const id of deduped) {
      const item = this.secretsById.get(id);
      if (!item || item.userId !== userId) {
        missing.push(id);
      }
    }
    if (missing.length > 0) {
      throw new SecretNotFoundError(missing);
    }
    return deduped;
  }

  setBotSecretIds(
    botId: string,
    userId: string,
    secretIds: readonly string[],
  ): string[] {
    const validIds = this.validateOwnedSecretIds(userId, secretIds);
    if (validIds.length === 0) {
      this.botSecretIds.delete(botId);
    } else {
      this.botSecretIds.set(botId, validIds);
    }
    return [...validIds];
  }
}

import { randomUUID } from 'node:crypto';
import type { McpConnectorDto } from '@bots/protocol';
import {
  DuplicateConnectorSlugError,
  type CreateMcpConnectorInput,
  type McpConnectorRecord,
  type UpdateMcpConnectorPatch,
} from './types.js';

interface StoredConnector extends McpConnectorRecord {
  deletedAt: Date | null;
}

function toDto(stored: StoredConnector): McpConnectorDto {
  const {
    deletedAt: _del,
    encryptedHeaders: _enc,
    encryptedOAuthState: _oauth,
    ...dto
  } = stored;
  return { ...dto, headerKeys: [...dto.headerKeys] };
}

function toRecord(stored: StoredConnector): McpConnectorRecord {
  const { deletedAt: _del, ...record } = stored;
  return { ...record, headerKeys: [...record.headerKeys] };
}

export class InMemoryConnectorStore {
  private readonly connectorsById = new Map<string, StoredConnector>();
  private readonly botConnectorIds = new Map<string, string[]>();

  listByUserId(userId: string): McpConnectorDto[] {
    const result: McpConnectorDto[] = [];
    for (const item of this.connectorsById.values()) {
      if (item.userId === userId && item.deletedAt === null) {
        result.push(toDto(item));
      }
    }
    return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  listRecordsByIds(
    userId: string,
    connectorIds: readonly string[],
  ): McpConnectorRecord[] {
    const wanted = new Set(connectorIds);
    const result: McpConnectorRecord[] = [];
    for (const item of this.connectorsById.values()) {
      if (
        item.userId === userId &&
        item.deletedAt === null &&
        wanted.has(item.id)
      ) {
        result.push(toRecord(item));
      }
    }
    return result;
  }

  findByIdForUser(
    connectorId: string,
    userId: string,
  ): McpConnectorDto | null {
    const item = this.connectorsById.get(connectorId);
    if (!item || item.userId !== userId || item.deletedAt !== null) {
      return null;
    }
    return toDto(item);
  }

  create(input: CreateMcpConnectorInput): McpConnectorDto {
    for (const existing of this.connectorsById.values()) {
      if (
        existing.userId === input.userId &&
        existing.deletedAt === null &&
        existing.slug === input.slug
      ) {
        throw new DuplicateConnectorSlugError(input.slug);
      }
    }

    const nowIso = new Date().toISOString();
    const stored: StoredConnector = {
      id: randomUUID(),
      userId: input.userId,
      name: input.name,
      slug: input.slug,
      transport: input.transport,
      url: input.url,
      authType: input.authType ?? 'headers',
      oauthStatus: input.oauthStatus ?? 'none',
      ...(input.oauthExpiresAt ? { oauthExpiresAt: input.oauthExpiresAt } : {}),
      encryptedOAuthState: input.encryptedOAuthState ?? '',
      encryptedHeaders: input.encryptedHeaders,
      headerKeys: [...input.headerKeys],
      approvalMode: input.approvalMode,
      enabled: input.enabled,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.connectorsById.set(stored.id, stored);
    return toDto(stored);
  }

  update(
    connectorId: string,
    userId: string,
    patch: UpdateMcpConnectorPatch,
  ): McpConnectorDto | null {
    const existing = this.connectorsById.get(connectorId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }
    const updated: StoredConnector = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.transport !== undefined ? { transport: patch.transport } : {}),
      ...(patch.url !== undefined ? { url: patch.url } : {}),
      ...(patch.authType !== undefined ? { authType: patch.authType } : {}),
      ...(patch.oauthStatus !== undefined
        ? { oauthStatus: patch.oauthStatus }
        : {}),
      ...(patch.oauthExpiresAt !== undefined
        ? patch.oauthExpiresAt === null
          ? { oauthExpiresAt: undefined }
          : { oauthExpiresAt: patch.oauthExpiresAt }
        : {}),
      ...(patch.encryptedOAuthState !== undefined
        ? { encryptedOAuthState: patch.encryptedOAuthState }
        : {}),
      ...(patch.encryptedHeaders !== undefined
        ? { encryptedHeaders: patch.encryptedHeaders }
        : {}),
      ...(patch.headerKeys !== undefined
        ? { headerKeys: [...patch.headerKeys] }
        : {}),
      ...(patch.approvalMode !== undefined
        ? { approvalMode: patch.approvalMode }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.connectorsById.set(connectorId, updated);
    return toDto(updated);
  }

  delete(connectorId: string, userId: string): boolean {
    const existing = this.connectorsById.get(connectorId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return false;
    }
    this.connectorsById.set(connectorId, {
      ...existing,
      deletedAt: new Date(),
      updatedAt: new Date().toISOString(),
    });
    for (const [botId, ids] of this.botConnectorIds.entries()) {
      if (ids.includes(connectorId)) {
        this.botConnectorIds.set(
          botId,
          ids.filter((id) => id !== connectorId),
        );
      }
    }
    return true;
  }

  getBotConnectorIds(botId: string): string[] {
    return [...(this.botConnectorIds.get(botId) ?? [])];
  }

  setBotConnectorIds(
    botId: string,
    userId: string,
    connectorIds: readonly string[],
  ): string[] {
    const validIds: string[] = [];
    const seen = new Set<string>();
    for (const id of connectorIds) {
      if (seen.has(id)) continue;
      const item = this.connectorsById.get(id);
      if (item && item.userId === userId && item.deletedAt === null) {
        seen.add(id);
        validIds.push(id);
      }
    }
    this.botConnectorIds.set(botId, validIds);
    return [...validIds];
  }
}

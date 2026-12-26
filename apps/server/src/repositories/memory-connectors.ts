import { randomUUID } from 'node:crypto';
import type { McpConnectorDto } from '@bots/protocol';
import {
  ConnectorNotFoundError,
  DuplicateConnectorSlugError,
  type CreateMcpConnectorInput,
  type DeleteConnectorResult,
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

  constructor(
    private readonly isActiveBotForUser: (
      botId: string,
      userId: string,
    ) => boolean,
  ) {}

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

  delete(connectorId: string, userId: string): DeleteConnectorResult {
    const existing = this.connectorsById.get(connectorId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return { deleted: false, affectedBotIds: [] };
    }
    const affectedBotIds: string[] = [];
    for (const [botId, ids] of this.botConnectorIds.entries()) {
      if (ids.includes(connectorId)) {
        if (this.isActiveBotForUser(botId, userId)) {
          affectedBotIds.push(botId);
        }
        this.botConnectorIds.set(
          botId,
          ids.filter((id) => id !== connectorId),
        );
      }
    }
    this.connectorsById.set(connectorId, {
      ...existing,
      deletedAt: new Date(),
      updatedAt: new Date().toISOString(),
    });
    return { deleted: true, affectedBotIds };
  }

  getBotConnectorIds(botId: string): string[] {
    return [...(this.botConnectorIds.get(botId) ?? [])];
  }

  clearBotConnectors(botId: string): void {
    this.botConnectorIds.delete(botId);
  }

  listBotIdsByConnectorId(userId: string, connectorId: string): string[] {
    const result: string[] = [];
    for (const [botId, ids] of this.botConnectorIds.entries()) {
      if (ids.includes(connectorId) && this.isActiveBotForUser(botId, userId)) {
        result.push(botId);
      }
    }
    return result;
  }

  validateOwnedConnectorIds(
    userId: string,
    connectorIds: readonly string[],
  ): string[] {
    const deduped = Array.from(new Set(connectorIds));
    const missing: string[] = [];
    for (const id of deduped) {
      const item = this.connectorsById.get(id);
      if (!item || item.userId !== userId || item.deletedAt !== null) {
        missing.push(id);
      }
    }
    if (missing.length > 0) {
      throw new ConnectorNotFoundError(missing);
    }
    return deduped;
  }

  setBotConnectorIds(
    botId: string,
    userId: string,
    connectorIds: readonly string[],
  ): string[] {
    const validIds = this.validateOwnedConnectorIds(userId, connectorIds);
    this.botConnectorIds.set(botId, validIds);
    return [...validIds];
  }

  attachConnectorToBot(
    botId: string,
    userId: string,
    connectorId: string,
  ): string[] {
    this.validateOwnedConnectorIds(userId, [connectorId]);
    const current = this.botConnectorIds.get(botId) ?? [];
    if (current.includes(connectorId)) {
      return [...current];
    }
    const next = [...current, connectorId];
    this.botConnectorIds.set(botId, next);
    return [...next];
  }
}

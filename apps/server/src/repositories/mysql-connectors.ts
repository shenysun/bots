import { randomUUID } from 'node:crypto';
import type { McpConnectorDto } from '@bots/protocol';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import {
  botsBotConnectors,
  botsBots,
  botsMcpConnectors,
} from '../db/schema.js';
import { toMcpConnectorDto, toMcpConnectorRecord } from './mappers.js';
import {
  ConnectorNotFoundError,
  DuplicateConnectorSlugError,
  type CreateMcpConnectorInput,
  type DeleteConnectorResult,
  type McpConnectorRecord,
  type UpdateMcpConnectorPatch,
} from './types.js';

export type MysqlTx = Parameters<Parameters<MySql2Database['transaction']>[0]>[0];

export async function validateOwnedConnectorIdsTx(
  tx: MysqlTx,
  userId: string,
  connectorIds: readonly string[],
): Promise<string[]> {
  const deduped = Array.from(new Set(connectorIds));
  if (deduped.length === 0) {
    return [];
  }
  const owned = await tx
    .select({ id: botsMcpConnectors.id })
    .from(botsMcpConnectors)
    .where(
      and(
        eq(botsMcpConnectors.userId, userId),
        isNull(botsMcpConnectors.deletedAt),
        inArray(botsMcpConnectors.id, deduped),
      ),
    );
  const ownedSet = new Set(owned.map((r) => r.id));
  const missing = deduped.filter((id) => !ownedSet.has(id));
  if (missing.length > 0) {
    throw new ConnectorNotFoundError(missing);
  }
  return deduped;
}

export async function replaceBotConnectorsTx(
  tx: MysqlTx,
  botId: string,
  userId: string,
  connectorIds: readonly string[],
): Promise<string[]> {
  const validIds = await validateOwnedConnectorIdsTx(tx, userId, connectorIds);
  await tx
    .delete(botsBotConnectors)
    .where(eq(botsBotConnectors.botId, botId));
  if (validIds.length > 0) {
    await tx.insert(botsBotConnectors).values(
      validIds.map((connectorId) => ({
        botId,
        connectorId,
      })),
    );
  }
  return validIds;
}

export class MysqlConnectorStore {
  constructor(private readonly db: MySql2Database) {}

  async listByUserId(userId: string): Promise<McpConnectorDto[]> {
    const rows = await this.db
      .select()
      .from(botsMcpConnectors)
      .where(
        and(
          eq(botsMcpConnectors.userId, userId),
          isNull(botsMcpConnectors.deletedAt),
        ),
      )
      .orderBy(asc(botsMcpConnectors.createdAt));
    return rows.map(toMcpConnectorDto);
  }

  async listRecordsByIds(
    userId: string,
    connectorIds: readonly string[],
  ): Promise<McpConnectorRecord[]> {
    if (connectorIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .select()
      .from(botsMcpConnectors)
      .where(
        and(
          eq(botsMcpConnectors.userId, userId),
          isNull(botsMcpConnectors.deletedAt),
          inArray(botsMcpConnectors.id, [...connectorIds]),
        ),
      );
    return rows.map(toMcpConnectorRecord);
  }

  async findByIdForUser(
    connectorId: string,
    userId: string,
  ): Promise<McpConnectorDto | null> {
    const rows = await this.db
      .select()
      .from(botsMcpConnectors)
      .where(
        and(
          eq(botsMcpConnectors.id, connectorId),
          eq(botsMcpConnectors.userId, userId),
          isNull(botsMcpConnectors.deletedAt),
        ),
      )
      .limit(1);
    return rows[0] ? toMcpConnectorDto(rows[0]) : null;
  }

  async create(input: CreateMcpConnectorInput): Promise<McpConnectorDto> {
    return this.db.transaction(async (tx) => {
      const existing = await tx
        .select({ id: botsMcpConnectors.id })
        .from(botsMcpConnectors)
        .where(
          and(
            eq(botsMcpConnectors.userId, input.userId),
            eq(botsMcpConnectors.slug, input.slug),
            isNull(botsMcpConnectors.deletedAt),
          ),
        )
        .limit(1);
      if (existing.length > 0) {
        throw new DuplicateConnectorSlugError(input.slug);
      }

      const now = new Date();
      const row = {
        id: randomUUID(),
        userId: input.userId,
        name: input.name,
        slug: input.slug,
        transport: input.transport,
        url: input.url,
        authType: input.authType ?? 'headers',
        oauthStatus: input.oauthStatus ?? 'none',
        oauthExpiresAt: input.oauthExpiresAt
          ? new Date(input.oauthExpiresAt)
          : null,
        encryptedOAuthState: input.encryptedOAuthState ?? '',
        encryptedHeaders: input.encryptedHeaders,
        headerKeysJson: JSON.stringify(input.headerKeys),
        approvalMode: input.approvalMode,
        enabled: input.enabled,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      await tx.insert(botsMcpConnectors).values(row);
      return toMcpConnectorDto(row);
    });
  }

  async update(
    connectorId: string,
    userId: string,
    patch: UpdateMcpConnectorPatch,
  ): Promise<McpConnectorDto | null> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(botsMcpConnectors)
        .where(
          and(
            eq(botsMcpConnectors.id, connectorId),
            eq(botsMcpConnectors.userId, userId),
            isNull(botsMcpConnectors.deletedAt),
          ),
        )
        .limit(1);
      const existing = rows[0];
      if (!existing) {
        return null;
      }

      const now = new Date();
      const nextValues = {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.transport !== undefined
          ? { transport: patch.transport }
          : {}),
        ...(patch.url !== undefined ? { url: patch.url } : {}),
        ...(patch.authType !== undefined ? { authType: patch.authType } : {}),
        ...(patch.oauthStatus !== undefined
          ? { oauthStatus: patch.oauthStatus }
          : {}),
        ...(patch.oauthExpiresAt !== undefined
          ? {
              oauthExpiresAt: patch.oauthExpiresAt
                ? new Date(patch.oauthExpiresAt)
                : null,
            }
          : {}),
        ...(patch.encryptedOAuthState !== undefined
          ? { encryptedOAuthState: patch.encryptedOAuthState }
          : {}),
        ...(patch.encryptedHeaders !== undefined
          ? { encryptedHeaders: patch.encryptedHeaders }
          : {}),
        ...(patch.headerKeys !== undefined
          ? { headerKeysJson: JSON.stringify(patch.headerKeys) }
          : {}),
        ...(patch.approvalMode !== undefined
          ? { approvalMode: patch.approvalMode }
          : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        updatedAt: now,
      };
      await tx
        .update(botsMcpConnectors)
        .set(nextValues)
        .where(eq(botsMcpConnectors.id, connectorId));
      return toMcpConnectorDto({ ...existing, ...nextValues });
    });
  }

  async delete(
    connectorId: string,
    userId: string,
  ): Promise<DeleteConnectorResult> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: botsMcpConnectors.id })
        .from(botsMcpConnectors)
        .where(
          and(
            eq(botsMcpConnectors.id, connectorId),
            eq(botsMcpConnectors.userId, userId),
            isNull(botsMcpConnectors.deletedAt),
          ),
        )
        .limit(1);
      if (!rows[0]) {
        return { deleted: false, affectedBotIds: [] };
      }

      const mountedRows = await tx
        .select({ botId: botsBotConnectors.botId })
        .from(botsBotConnectors)
        .innerJoin(botsBots, eq(botsBotConnectors.botId, botsBots.id))
        .where(
          and(
            eq(botsBotConnectors.connectorId, connectorId),
            eq(botsBots.userId, userId),
            isNull(botsBots.deletedAt),
          ),
        );
      const affectedBotIds = Array.from(
        new Set(mountedRows.map((r) => r.botId)),
      );

      const now = new Date();
      await tx
        .update(botsMcpConnectors)
        .set({ deletedAt: now, updatedAt: now })
        .where(eq(botsMcpConnectors.id, connectorId));
      await tx
        .delete(botsBotConnectors)
        .where(eq(botsBotConnectors.connectorId, connectorId));
      return { deleted: true, affectedBotIds };
    });
  }

  async listBotIdsByConnectorId(
    userId: string,
    connectorId: string,
  ): Promise<string[]> {
    const rows = await this.db
      .select({ botId: botsBotConnectors.botId })
      .from(botsBotConnectors)
      .innerJoin(botsBots, eq(botsBotConnectors.botId, botsBots.id))
      .where(
        and(
          eq(botsBotConnectors.connectorId, connectorId),
          eq(botsBots.userId, userId),
          isNull(botsBots.deletedAt),
        ),
      );
    return Array.from(new Set(rows.map((r) => r.botId)));
  }

  async loadBotConnectorIdsMap(
    botIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (botIds.length === 0) {
      return map;
    }
    const rows = await this.db
      .select({
        botId: botsBotConnectors.botId,
        connectorId: botsBotConnectors.connectorId,
      })
      .from(botsBotConnectors)
      .where(inArray(botsBotConnectors.botId, [...botIds]))
      .orderBy(asc(botsBotConnectors.createdAt), asc(botsBotConnectors.connectorId));

    for (const row of rows) {
      const list = map.get(row.botId) ?? [];
      list.push(row.connectorId);
      map.set(row.botId, list);
    }
    return map;
  }

  async setBotConnectors(
    botId: string,
    userId: string,
    connectorIds: readonly string[],
  ): Promise<typeof botsBots.$inferSelect | null> {
    return this.db.transaction(async (tx) => {
      const botRows = await tx
        .select()
        .from(botsBots)
        .where(
          and(
            eq(botsBots.id, botId),
            eq(botsBots.userId, userId),
            isNull(botsBots.deletedAt),
          ),
        )
        .limit(1);
      const bot = botRows[0];
      if (!bot) {
        return null;
      }

      await replaceBotConnectorsTx(tx, botId, userId, connectorIds);
      return bot;
    });
  }

  async attachToBot(
    botId: string,
    userId: string,
    connectorId: string,
  ): Promise<typeof botsBots.$inferSelect | null> {
    return this.db.transaction(async (tx) => {
      const botRows = await tx
        .select()
        .from(botsBots)
        .where(
          and(
            eq(botsBots.id, botId),
            eq(botsBots.userId, userId),
            isNull(botsBots.deletedAt),
          ),
        )
        .limit(1);
      const bot = botRows[0];
      if (!bot) {
        return null;
      }

      await validateOwnedConnectorIdsTx(tx, userId, [connectorId]);
      await tx
        .insert(botsBotConnectors)
        .values({ botId, connectorId })
        .onDuplicateKeyUpdate({ set: { connectorId } });
      return bot;
    });
  }
}

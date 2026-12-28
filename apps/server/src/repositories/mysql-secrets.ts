import { randomUUID } from 'node:crypto';
import type { ExecutionSecretDto } from '@bots/protocol';
import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import {
  botsBotSecrets,
  botsBots,
  botsExecutionSecrets,
} from '../db/schema.js';
import { toExecutionSecretDto, toExecutionSecretRecord } from './mappers.js';
import {
  DuplicateSecretNameError,
  SecretNotFoundError,
  type CreateExecutionSecretInput,
  type DeleteExecutionSecretResult,
  type ExecutionSecretRecord,
  type UpdateExecutionSecretPatch,
} from './secret-types.js';

type MysqlTx = Parameters<Parameters<MySql2Database['transaction']>[0]>[0];

function isDupEntryError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  if ('code' in err && err.code === 'ER_DUP_ENTRY') return true;
  if ('cause' in err) return isDupEntryError(err.cause);
  return false;
}

async function validateOwnedSecretIdsTx(
  tx: MysqlTx,
  userId: string,
  secretIds: readonly string[],
): Promise<string[]> {
  const deduped = Array.from(new Set(secretIds));
  if (deduped.length === 0) {
    return [];
  }
  const owned = await tx
    .select({ id: botsExecutionSecrets.id })
    .from(botsExecutionSecrets)
    .where(
      and(
        eq(botsExecutionSecrets.userId, userId),
        inArray(botsExecutionSecrets.id, deduped),
      ),
    );
  const ownedSet = new Set(owned.map((r) => r.id));
  const missing = deduped.filter((id) => !ownedSet.has(id));
  if (missing.length > 0) {
    throw new SecretNotFoundError(missing);
  }
  return deduped;
}

export class MysqlSecretStore {
  constructor(private readonly db: MySql2Database) {}

  async listByUserId(userId: string): Promise<ExecutionSecretDto[]> {
    const rows = await this.db
      .select()
      .from(botsExecutionSecrets)
      .where(eq(botsExecutionSecrets.userId, userId))
      .orderBy(asc(botsExecutionSecrets.createdAt));
    return rows.map(toExecutionSecretDto);
  }

  async listByIds(
    userId: string,
    secretIds: readonly string[],
  ): Promise<ExecutionSecretDto[]> {
    if (secretIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .select()
      .from(botsExecutionSecrets)
      .where(
        and(
          eq(botsExecutionSecrets.userId, userId),
          inArray(botsExecutionSecrets.id, [...secretIds]),
        ),
      )
      .orderBy(asc(botsExecutionSecrets.createdAt));
    return rows.map(toExecutionSecretDto);
  }

  async listRecordsByIds(
    userId: string,
    secretIds: readonly string[],
  ): Promise<ExecutionSecretRecord[]> {
    if (secretIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .select()
      .from(botsExecutionSecrets)
      .where(
        and(
          eq(botsExecutionSecrets.userId, userId),
          inArray(botsExecutionSecrets.id, [...secretIds]),
        ),
      )
      .orderBy(asc(botsExecutionSecrets.createdAt));
    return rows.map(toExecutionSecretRecord);
  }

  async findByIdForUser(
    secretId: string,
    userId: string,
  ): Promise<ExecutionSecretDto | null> {
    const rows = await this.db
      .select()
      .from(botsExecutionSecrets)
      .where(
        and(
          eq(botsExecutionSecrets.id, secretId),
          eq(botsExecutionSecrets.userId, userId),
        ),
      )
      .limit(1);
    return rows[0] ? toExecutionSecretDto(rows[0]) : null;
  }

  async create(input: CreateExecutionSecretInput): Promise<ExecutionSecretDto> {
    try {
      return await this.db.transaction(async (tx) => {
        const existing = await tx
          .select({ id: botsExecutionSecrets.id })
          .from(botsExecutionSecrets)
          .where(
            and(
              eq(botsExecutionSecrets.userId, input.userId),
              eq(botsExecutionSecrets.name, input.name),
            ),
          )
          .limit(1);
        if (existing.length > 0) {
          throw new DuplicateSecretNameError(input.name);
        }

        const now = new Date();
        const row = {
          id: randomUUID(),
          userId: input.userId,
          name: input.name,
          description: input.description ?? '',
          encryptedValue: input.encryptedValue,
          targetScope: input.targetScope ?? 'both',
          createdAt: now,
          updatedAt: now,
        };
        await tx.insert(botsExecutionSecrets).values(row);
        return toExecutionSecretDto(row);
      });
    } catch (err) {
      if (err instanceof DuplicateSecretNameError || isDupEntryError(err)) {
        throw new DuplicateSecretNameError(input.name);
      }
      throw err;
    }
  }

  async update(
    secretId: string,
    userId: string,
    patch: UpdateExecutionSecretPatch,
  ): Promise<ExecutionSecretDto | null> {
    try {
      return await this.db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(botsExecutionSecrets)
          .where(
            and(
              eq(botsExecutionSecrets.id, secretId),
              eq(botsExecutionSecrets.userId, userId),
            ),
          )
          .limit(1);
        const existing = rows[0];
        if (!existing) {
          return null;
        }

        if (patch.name !== undefined && patch.name !== existing.name) {
          const dup = await tx
            .select({ id: botsExecutionSecrets.id })
            .from(botsExecutionSecrets)
            .where(
              and(
                eq(botsExecutionSecrets.userId, userId),
                eq(botsExecutionSecrets.name, patch.name),
                ne(botsExecutionSecrets.id, secretId),
              ),
            )
            .limit(1);
          if (dup.length > 0) {
            throw new DuplicateSecretNameError(patch.name);
          }
        }

        const now = new Date(
          Math.max(Date.now(), existing.updatedAt.getTime() + 1),
        );
        const nextValues = {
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
          updatedAt: now,
        };
        await tx
          .update(botsExecutionSecrets)
          .set(nextValues)
          .where(eq(botsExecutionSecrets.id, secretId));
        return toExecutionSecretDto({ ...existing, ...nextValues });
      });
    } catch (err) {
      if (
        patch.name !== undefined &&
        (err instanceof DuplicateSecretNameError || isDupEntryError(err))
      ) {
        throw new DuplicateSecretNameError(patch.name);
      }
      throw err;
    }
  }

  async delete(
    secretId: string,
    userId: string,
  ): Promise<DeleteExecutionSecretResult> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: botsExecutionSecrets.id })
        .from(botsExecutionSecrets)
        .where(
          and(
            eq(botsExecutionSecrets.id, secretId),
            eq(botsExecutionSecrets.userId, userId),
          ),
        )
        .limit(1);
      if (!rows[0]) {
        return { deleted: false, affectedBotIds: [] };
      }

      const mountedRows = await tx
        .select({ botId: botsBotSecrets.botId })
        .from(botsBotSecrets)
        .innerJoin(botsBots, eq(botsBotSecrets.botId, botsBots.id))
        .where(
          and(
            eq(botsBotSecrets.secretId, secretId),
            eq(botsBots.userId, userId),
            isNull(botsBots.deletedAt),
          ),
        );
      const affectedBotIds = Array.from(
        new Set(mountedRows.map((r) => r.botId)),
      );

      await tx
        .delete(botsBotSecrets)
        .where(eq(botsBotSecrets.secretId, secretId));
      await tx
        .delete(botsExecutionSecrets)
        .where(eq(botsExecutionSecrets.id, secretId));
      return { deleted: true, affectedBotIds };
    });
  }

  async listBotIdsBySecretId(
    userId: string,
    secretId: string,
  ): Promise<string[]> {
    const rows = await this.db
      .select({ botId: botsBotSecrets.botId })
      .from(botsBotSecrets)
      .innerJoin(botsBots, eq(botsBotSecrets.botId, botsBots.id))
      .where(
        and(
          eq(botsBotSecrets.secretId, secretId),
          eq(botsBots.userId, userId),
          isNull(botsBots.deletedAt),
        ),
      );
    return Array.from(new Set(rows.map((r) => r.botId)));
  }

  async loadBotSecretIdsMap(
    botIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (botIds.length === 0) {
      return map;
    }
    const rows = await this.db
      .select({
        botId: botsBotSecrets.botId,
        secretId: botsBotSecrets.secretId,
      })
      .from(botsBotSecrets)
      .where(inArray(botsBotSecrets.botId, [...botIds]));

    for (const row of rows) {
      const list = map.get(row.botId) ?? [];
      list.push(row.secretId);
      map.set(row.botId, list);
    }
    return map;
  }

  async setBotSecrets(
    botId: string,
    userId: string,
    secretIds: readonly string[],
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
        .for('update')
        .limit(1);
      const bot = botRows[0];
      if (!bot) {
        return null;
      }

      const validIds = await validateOwnedSecretIdsTx(tx, userId, secretIds);
      await tx.delete(botsBotSecrets).where(eq(botsBotSecrets.botId, botId));
      if (validIds.length > 0) {
        await tx.insert(botsBotSecrets).values(
          validIds.map((secretId) => ({
            botId,
            secretId,
          })),
        );
      }
      return bot;
    });
  }
}

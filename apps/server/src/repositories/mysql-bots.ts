import { randomUUID } from 'node:crypto';
import type { BotDto } from '@bots/protocol';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import {
  botsBotConnectors,
  botsBotSecrets,
  botsBotSkills,
  botsBots,
} from '../db/schema.js';
import {
  buildResetBotValues,
  DEFAULT_BOT_CAPABILITIES,
  type BotUpdatePatch,
  type CreateDerivedBotInput,
  type CreateDerivedBotResult,
} from './bot-defaults.js';
import {
  normalizeMaxStepsInput,
  optionalUsdToSpendCents,
  toBotDto,
  toBotRecord,
} from './mappers.js';
import { cascadeDeleteChannelBindingsByTargetTx } from './mysql-channels.js';
import {
  replaceBotConnectorsTx,
  validateOwnedConnectorIdsTx,
  type MysqlConnectorStore,
} from './mysql-connectors.js';
import { cascadeDeleteRoutinesByTargetTx } from './mysql-routines.js';
import type { MysqlSecretStore } from './mysql-secrets.js';
import type { MysqlSkillStore } from './mysql-skills.js';
import { DefaultBotProtectedError, type BotRecord } from './types.js';

export class MySqlBotHelpers {
  constructor(
    private readonly db: MySql2Database,
    private readonly connectors: MysqlConnectorStore,
    private readonly skills: MysqlSkillStore,
    private readonly secrets: MysqlSecretStore,
  ) {}

  async hydrateDto(row: typeof botsBots.$inferSelect): Promise<BotDto> {
    const [connectorMap, skillMap, secretMap] = await Promise.all([
      this.connectors.loadBotConnectorIdsMap([row.id]),
      this.skills.loadBotSkillIdsMap([row.id]),
      this.secrets.loadBotSecretIdsMap([row.id]),
    ]);
    return toBotDto(
      row,
      connectorMap.get(row.id) ?? [],
      skillMap.get(row.id) ?? [],
      secretMap.get(row.id) ?? [],
    );
  }

  async hydrateRecord(row: typeof botsBots.$inferSelect): Promise<BotRecord> {
    const [connectorMap, skillMap, secretMap] = await Promise.all([
      this.connectors.loadBotConnectorIdsMap([row.id]),
      this.skills.loadBotSkillIdsMap([row.id]),
      this.secrets.loadBotSecretIdsMap([row.id]),
    ]);
    return toBotRecord(
      row,
      connectorMap.get(row.id) ?? [],
      skillMap.get(row.id) ?? [],
      secretMap.get(row.id) ?? [],
    );
  }

  async listByUserId(userId: string): Promise<BotDto[]> {
    const records = await this.listRecordsByUserId(userId);
    return records.map(({ sdkSessionId: _sdk, ...dto }) => dto);
  }

  async listRecordsByUserId(userId: string): Promise<BotRecord[]> {
    const rows = await this.db
      .select()
      .from(botsBots)
      .where(and(eq(botsBots.userId, userId), isNull(botsBots.deletedAt)))
      .orderBy(desc(botsBots.isDefault), asc(botsBots.createdAt));
    const botIds = rows.map((r) => r.id);
    const [connectorMap, skillMap, secretMap] = await Promise.all([
      this.connectors.loadBotConnectorIdsMap(botIds),
      this.skills.loadBotSkillIdsMap(botIds),
      this.secrets.loadBotSecretIdsMap(botIds),
    ]);
    return rows.map((r) =>
      toBotRecord(
        r,
        connectorMap.get(r.id) ?? [],
        skillMap.get(r.id) ?? [],
        secretMap.get(r.id) ?? [],
      ),
    );
  }

  async findByIdForUser(botId: string, userId: string): Promise<BotDto | null> {
    const rows = await this.db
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
    return rows[0] ? this.hydrateDto(rows[0]) : null;
  }

  async findRecordByIdForUser(
    botId: string,
    userId: string,
  ): Promise<BotRecord | null> {
    const rows = await this.db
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
    return rows[0] ? this.hydrateRecord(rows[0]) : null;
  }

  async updateSdkSessionId(
    botId: string,
    userId: string,
    sdkSessionId: string,
  ): Promise<BotRecord | null> {
    const updatedRow = await this.db.transaction(async (tx) => {
      const rows = await tx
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
      const existing = rows[0];
      if (!existing) {
        return null;
      }
      const now = new Date();
      await tx
        .update(botsBots)
        .set({ sdkSessionId, updatedAt: now })
        .where(eq(botsBots.id, botId));
      return { ...existing, sdkSessionId, updatedAt: now };
    });
    return updatedRow ? this.hydrateRecord(updatedRow) : null;
  }

  async createDerived(
    input: CreateDerivedBotInput,
  ): Promise<CreateDerivedBotResult> {
    return this.db.transaction(async (tx) => {
      const validConnectorIds =
        input.connectorIds !== undefined
          ? await validateOwnedConnectorIdsTx(tx, input.userId, input.connectorIds)
          : [];
      const now = new Date();
      const botId = randomUUID();
      const botRow = {
        id: botId,
        userId: input.userId,
        name: input.name,
        description: input.description ?? '',
        avatar: input.avatar ?? 'bot',
        systemPrompt: input.systemPrompt,
        memoryNotes: input.memoryNotes ?? DEFAULT_BOT_CAPABILITIES.memoryNotes,
        executionEnabled:
          input.executionEnabled ?? DEFAULT_BOT_CAPABILITIES.executionEnabled,
        webSearchEnabled:
          input.webSearchEnabled ?? DEFAULT_BOT_CAPABILITIES.webSearchEnabled,
        targetPreference:
          input.targetPreference ?? DEFAULT_BOT_CAPABILITIES.targetPreference,
        preferredMachineId: input.preferredMachineId ?? null,
        modelTier: input.modelTier ?? null,
        maxStepsPerRun: normalizeMaxStepsInput(input.maxSteps),
        maxSpendCents: optionalUsdToSpendCents(input.maxSpendUsd),
        isDefault: false,
        sdkSessionId: null,
        archivedAt: null,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      await tx.insert(botsBots).values(botRow);
      if (validConnectorIds.length > 0) {
        await tx.insert(botsBotConnectors).values(
          validConnectorIds.map((connectorId) => ({ botId, connectorId })),
        );
      }
      return { bot: toBotDto(botRow, validConnectorIds, []) };
    });
  }

  async update(
    botId: string,
    userId: string,
    patch: BotUpdatePatch,
  ): Promise<BotDto | null> {
    const updatedRow = await this.db.transaction(async (tx) => {
      const rows = await tx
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
      const existing = rows[0];
      if (!existing) {
        return null;
      }
      if (patch.connectorIds !== undefined) {
        await replaceBotConnectorsTx(tx, botId, userId, patch.connectorIds);
      }
      const now = new Date();
      const nextValues = {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined
          ? { description: patch.description }
          : {}),
        ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
        ...(patch.systemPrompt !== undefined
          ? { systemPrompt: patch.systemPrompt }
          : {}),
        ...(patch.memoryNotes !== undefined
          ? { memoryNotes: patch.memoryNotes }
          : {}),
        ...(patch.executionEnabled !== undefined
          ? { executionEnabled: patch.executionEnabled }
          : {}),
        ...(patch.webSearchEnabled !== undefined
          ? { webSearchEnabled: patch.webSearchEnabled }
          : {}),
        ...(patch.targetPreference !== undefined
          ? { targetPreference: patch.targetPreference }
          : {}),
        ...(patch.preferredMachineId !== undefined
          ? { preferredMachineId: patch.preferredMachineId }
          : {}),
        ...(patch.modelTier !== undefined
          ? { modelTier: patch.modelTier }
          : {}),
        ...(patch.maxSteps !== undefined
          ? { maxStepsPerRun: normalizeMaxStepsInput(patch.maxSteps) }
          : {}),
        ...(patch.maxSpendUsd !== undefined
          ? { maxSpendCents: optionalUsdToSpendCents(patch.maxSpendUsd) }
          : {}),
        updatedAt: now,
      };
      await tx.update(botsBots).set(nextValues).where(eq(botsBots.id, botId));
      return { ...existing, ...nextValues };
    });
    return updatedRow ? this.hydrateDto(updatedRow) : null;
  }

  async resetToDefaults(botId: string, userId: string): Promise<BotDto | null> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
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
      const existing = rows[0];
      if (!existing) {
        return null;
      }
      const now = new Date();
      const {
        maxSteps: resetMaxSteps,
        maxSpendUsd: resetMaxSpendUsd,
        ...restDefaults
      } = buildResetBotValues(existing.isDefault);
      const nextValues = {
        ...restDefaults,
        maxStepsPerRun: normalizeMaxStepsInput(resetMaxSteps),
        maxSpendCents: optionalUsdToSpendCents(resetMaxSpendUsd),
        updatedAt: now,
      };
      await tx.update(botsBots).set(nextValues).where(eq(botsBots.id, botId));
      await tx
        .delete(botsBotConnectors)
        .where(eq(botsBotConnectors.botId, botId));
      await tx.delete(botsBotSkills).where(eq(botsBotSkills.botId, botId));
      await tx.delete(botsBotSecrets).where(eq(botsBotSecrets.botId, botId));
      return toBotDto({ ...existing, ...nextValues }, [], [], []);
    });
  }

  async setArchived(
    botId: string,
    userId: string,
    archived: boolean,
  ): Promise<BotDto | null> {
    const updatedRow = await this.db.transaction(async (tx) => {
      const rows = await tx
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
      const existing = rows[0];
      if (!existing) {
        return null;
      }
      if (existing.isDefault) {
        if (archived) {
          throw new DefaultBotProtectedError(
            'Default main Bot cannot be archived',
          );
        }
        if (existing.archivedAt !== null) {
          await tx
            .update(botsBots)
            .set({ archivedAt: null })
            .where(eq(botsBots.id, botId));
        }
        return { ...existing, archivedAt: null };
      }

      const nextArchivedAt = archived
        ? (existing.archivedAt ?? new Date())
        : null;
      if (
        (existing.archivedAt?.getTime() ?? null) !==
        (nextArchivedAt?.getTime() ?? null)
      ) {
        await tx
          .update(botsBots)
          .set({ archivedAt: nextArchivedAt })
          .where(eq(botsBots.id, botId));
      }
      return { ...existing, archivedAt: nextArchivedAt };
    });
    return updatedRow ? this.hydrateDto(updatedRow) : null;
  }

  async delete(botId: string, userId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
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

      const bot = rows[0];
      if (!bot) {
        return false;
      }
      if (bot.isDefault) {
        throw new DefaultBotProtectedError();
      }
      const now = new Date();
      await tx
        .update(botsBots)
        .set({ deletedAt: now, updatedAt: now })
        .where(eq(botsBots.id, botId));
      await tx
        .delete(botsBotConnectors)
        .where(eq(botsBotConnectors.botId, botId));
      await tx.delete(botsBotSkills).where(eq(botsBotSkills.botId, botId));
      await tx.delete(botsBotSecrets).where(eq(botsBotSecrets.botId, botId));
      await cascadeDeleteRoutinesByTargetTx(tx, 'bot', botId, userId, now);
      await cascadeDeleteChannelBindingsByTargetTx(tx, 'bot', botId, userId);
      return true;
    });
  }
}

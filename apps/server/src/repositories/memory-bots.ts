import { randomUUID } from 'node:crypto';
import type { BotDto } from '@bots/protocol';
import {
  buildResetBotValues,
  DEFAULT_BOT_CAPABILITIES,
  DEFAULT_PRIME_BOT_CONFIG,
  type BotUpdatePatch,
  type CreateDerivedBotInput,
} from './bot-defaults.js';
import { normalizeMaxSpendUsdInput, normalizeMaxStepsInput } from './mappers.js';
import { DefaultBotProtectedError, type BotRecord } from './types.js';

interface StoredBot extends BotRecord {
  deletedAt: Date | null;
}

function toBotDto(stored: StoredBot): BotDto {
  const { deletedAt: _del, sdkSessionId: _sdk, ...dto } = stored;
  return dto;
}

function toBotRecord(stored: StoredBot): BotRecord {
  const { deletedAt: _del, ...record } = stored;
  return record;
}

export interface InMemoryBotsStoreHydrators {
  readonly getConnectorIds: (botId: string) => string[];
  readonly getSkillIds: (botId: string) => string[];
  readonly getSecretIds: (botId: string) => string[];
}

export class InMemoryBotsStore {
  private readonly botsById = new Map<string, StoredBot>();

  constructor(private readonly hydrators: InMemoryBotsStoreHydrators) {}

  private hydrateDto(stored: StoredBot): BotDto {
    return {
      ...toBotDto(stored),
      connectorIds: this.hydrators.getConnectorIds(stored.id),
      skillIds: this.hydrators.getSkillIds(stored.id),
      secretIds: this.hydrators.getSecretIds(stored.id),
    };
  }

  private hydrateRecord(stored: StoredBot): BotRecord {
    return {
      ...toBotRecord(stored),
      connectorIds: this.hydrators.getConnectorIds(stored.id),
      skillIds: this.hydrators.getSkillIds(stored.id),
      secretIds: this.hydrators.getSecretIds(stored.id),
    };
  }

  hasActiveBot(botId: string, userId: string): boolean {
    const bot = this.botsById.get(botId);
    return bot !== undefined && bot.userId === userId && bot.deletedAt === null;
  }

  seedDefaultBot(userId: string, nowIso: string): BotDto {
    const botId = randomUUID();
    const defaultBot: StoredBot = {
      id: botId,
      userId,
      ...DEFAULT_PRIME_BOT_CONFIG,
      skillIds: [],
      secretIds: [],
      isDefault: true,
      sdkSessionId: null,
      archivedAt: null,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.botsById.set(botId, defaultBot);
    return this.hydrateDto(defaultBot);
  }

  listByUserId(userId: string): BotDto[] {
    return this.listRecordsByUserId(userId).map(
      ({ sdkSessionId: _sdk, ...dto }) => dto,
    );
  }

  listRecordsByUserId(userId: string): BotRecord[] {
    const result: BotRecord[] = [];
    for (const bot of this.botsById.values()) {
      if (bot.userId === userId && bot.deletedAt === null) {
        result.push(this.hydrateRecord(bot));
      }
    }
    return result.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.createdAt.localeCompare(b.createdAt);
    });
  }

  findByIdForUser(botId: string, userId: string): BotDto | null {
    const bot = this.botsById.get(botId);
    if (!bot || bot.userId !== userId || bot.deletedAt !== null) {
      return null;
    }
    return this.hydrateDto(bot);
  }

  findRecordByIdForUser(botId: string, userId: string): BotRecord | null {
    const bot = this.botsById.get(botId);
    if (!bot || bot.userId !== userId || bot.deletedAt !== null) {
      return null;
    }
    return this.hydrateRecord(bot);
  }

  updateSdkSessionId(
    botId: string,
    userId: string,
    sdkSessionId: string,
  ): BotRecord | null {
    const bot = this.botsById.get(botId);
    if (!bot || bot.userId !== userId || bot.deletedAt !== null) {
      return null;
    }
    const updated: StoredBot = {
      ...bot,
      sdkSessionId,
      updatedAt: new Date().toISOString(),
    };
    this.botsById.set(botId, updated);
    return this.hydrateRecord(updated);
  }

  createDerivedSync(input: CreateDerivedBotInput): BotDto {
    const nowIso = new Date().toISOString();
    const botId = randomUUID();
    const storedBot: StoredBot = {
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
      maxSteps: normalizeMaxStepsInput(input.maxSteps),
      maxSpendUsd: normalizeMaxSpendUsdInput(input.maxSpendUsd),
      skillIds: [],
      secretIds: [],
      isDefault: false,
      sdkSessionId: null,
      archivedAt: null,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.botsById.set(botId, storedBot);
    return this.hydrateDto(storedBot);
  }

  update(botId: string, userId: string, patch: BotUpdatePatch): BotDto | null {
    const existing = this.botsById.get(botId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }
    const updated: StoredBot = {
      ...existing,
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
      ...(patch.modelTier !== undefined ? { modelTier: patch.modelTier } : {}),
      ...(patch.maxSteps !== undefined
        ? { maxSteps: normalizeMaxStepsInput(patch.maxSteps) }
        : {}),
      ...(patch.maxSpendUsd !== undefined
        ? { maxSpendUsd: normalizeMaxSpendUsdInput(patch.maxSpendUsd) }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    this.botsById.set(botId, updated);
    return this.hydrateDto(updated);
  }

  resetToDefaults(botId: string, userId: string): BotDto | null {
    const existing = this.botsById.get(botId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }
    const defaults = buildResetBotValues(existing.isDefault);
    const updated: StoredBot = {
      ...existing,
      ...defaults,
      updatedAt: new Date().toISOString(),
    };
    this.botsById.set(botId, updated);
    return this.hydrateDto(updated);
  }

  setArchived(botId: string, userId: string, archived: boolean): BotDto | null {
    const existing = this.botsById.get(botId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }
    if (existing.isDefault) {
      if (archived) {
        throw new DefaultBotProtectedError(
          'Default main Bot cannot be archived',
        );
      }
      const next: StoredBot = { ...existing, archivedAt: null };
      this.botsById.set(botId, next);
      return this.hydrateDto(next);
    }
    const nextArchivedAt = archived
      ? (existing.archivedAt ?? new Date().toISOString())
      : null;
    const updated: StoredBot = {
      ...existing,
      archivedAt: nextArchivedAt,
    };
    this.botsById.set(botId, updated);
    return this.hydrateDto(updated);
  }

  softDelete(botId: string, userId: string, now: Date): boolean {
    const bot = this.botsById.get(botId);
    if (!bot || bot.userId !== userId || bot.deletedAt !== null) {
      return false;
    }
    if (bot.isDefault) {
      throw new DefaultBotProtectedError();
    }
    this.botsById.set(botId, {
      ...bot,
      deletedAt: now,
      updatedAt: now.toISOString(),
    });
    return true;
  }
}

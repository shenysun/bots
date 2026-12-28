import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, gt, inArray, isNull } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import type {
  ChannelBindingDto,
  ChannelExternalChatType,
  ChannelPairingCodeDto,
  ChannelProvider,
  ChannelStatus,
  ChannelTargetType,
  ExternalChannelDto,
} from '@bots/protocol';
import {
  botsBots,
  botsChannelBindings,
  botsChannelPairingCodes,
  botsChannels,
  botsGroups,
} from '../db/schema.js';
import {
  CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER,
  CHANNEL_PAIRING_CODE_TTL_MS,
  generatePairingCode,
  hashPairingCode,
  PairingCodeInvalidError,
  PairingCodeLimitExceededError,
  toExternalChannelDto,
  type ChannelStore,
  type ConsumePairingCodeInput,
  type CreateChannelInput,
  type CreatePairingCodeInput,
  type ExternalChannelRecord,
  type UpdateChannelBindingPatch,
  type UpdateChannelPatch,
} from './channel-types.js';
import { clearDigestBindingReferencesTx } from './mysql-digest.js';

type DbOrTx = Parameters<Parameters<MySql2Database['transaction']>[0]>[0] | MySql2Database;

function toChannelRecord(row: typeof botsChannels.$inferSelect): ExternalChannelRecord {
  return {
    id: row.id, userId: row.userId, provider: row.provider as ChannelProvider, name: row.name,
    encryptedCredentials: row.encryptedCredentials, credentialHint: row.credentialHint,
    enabled: row.enabled, status: row.status as ChannelStatus, lastError: row.lastError ?? null,
    cursor: row.cursor ?? null, deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

function toBindingDto(row: typeof botsChannelBindings.$inferSelect): ChannelBindingDto {
  return {
    id: row.id, channelId: row.channelId, userId: row.userId,
    externalChatId: row.externalChatId, externalChatType: row.externalChatType as ChannelExternalChatType,
    externalChatTitle: row.externalChatTitle ?? null, ownerExternalUserId: row.ownerExternalUserId,
    targetType: row.targetType as ChannelTargetType, targetId: row.targetId,
    notifyProactive: row.notifyProactive, inboundOnly: row.inboundOnly,
    preferredMachineId: row.preferredMachineId ?? null,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

async function targetExistsTx(
  dbOrTx: DbOrTx,
  targetType: ChannelTargetType,
  targetId: string,
  userId: string,
): Promise<boolean> {
  if (targetType === 'bot') {
    const rows = await dbOrTx.select({ id: botsBots.id }).from(botsBots)
      .where(and(eq(botsBots.id, targetId), eq(botsBots.userId, userId), isNull(botsBots.deletedAt)))
      .limit(1);
    return rows.length > 0;
  }
  const rows = await dbOrTx.select({ id: botsGroups.id }).from(botsGroups)
    .where(and(eq(botsGroups.id, targetId), eq(botsGroups.userId, userId), isNull(botsGroups.deletedAt)))
    .limit(1);
  return rows.length > 0;
}

export async function cascadeDeleteChannelBindingsByTargetTx(
  dbOrTx: DbOrTx,
  targetType: ChannelTargetType,
  targetId: string,
  userId: string,
): Promise<number> {
  const rows = await dbOrTx
    .select({ id: botsChannelBindings.id })
    .from(botsChannelBindings)
    .where(
      and(
        eq(botsChannelBindings.userId, userId),
        eq(botsChannelBindings.targetType, targetType),
        eq(botsChannelBindings.targetId, targetId),
      ),
    );
  if (rows.length === 0) {
    return 0;
  }
  const bindingIds = rows.map((row) => row.id);
  const [result] = await dbOrTx
    .delete(botsChannelBindings)
    .where(inArray(botsChannelBindings.id, bindingIds));
  await clearDigestBindingReferencesTx(dbOrTx, userId, bindingIds, new Date());
  return result.affectedRows;
}

export class MysqlChannelStore implements ChannelStore {
  constructor(private readonly db: MySql2Database) {}

  async listChannelsByUserId(userId: string): Promise<ExternalChannelDto[]> {
    const [records, bindings] = await Promise.all([
      this.listChannelRecordsByUserId(userId),
      this.listBindingsByUserId(userId),
    ]);
    const byChannel = new Map<string, ChannelBindingDto[]>();
    for (const b of bindings) {
      const list = byChannel.get(b.channelId) ?? [];
      list.push(b);
      byChannel.set(b.channelId, list);
    }
    return records.map((r) => toExternalChannelDto(r, byChannel.get(r.id) ?? []));
  }

  async listChannelRecordsByUserId(userId: string): Promise<ExternalChannelRecord[]> {
    const rows = await this.db.select().from(botsChannels)
      .where(and(eq(botsChannels.userId, userId), isNull(botsChannels.deletedAt)))
      .orderBy(asc(botsChannels.createdAt));
    return rows.map(toChannelRecord);
  }

  async listEnabledChannelRecords(): Promise<ExternalChannelRecord[]> {
    const rows = await this.db.select().from(botsChannels)
      .where(and(eq(botsChannels.enabled, true), isNull(botsChannels.deletedAt)));
    return rows.map(toChannelRecord);
  }

  async findChannelById(channelId: string): Promise<ExternalChannelRecord | null> {
    const rows = await this.db.select().from(botsChannels)
      .where(and(eq(botsChannels.id, channelId), isNull(botsChannels.deletedAt)))
      .limit(1);
    return rows[0] ? toChannelRecord(rows[0]) : null;
  }

  async findChannelByIdForUser(channelId: string, userId: string): Promise<ExternalChannelRecord | null> {
    const rows = await this.db.select().from(botsChannels)
      .where(and(eq(botsChannels.id, channelId), eq(botsChannels.userId, userId), isNull(botsChannels.deletedAt)))
      .limit(1);
    return rows[0] ? toChannelRecord(rows[0]) : null;
  }

  async createChannel(input: CreateChannelInput): Promise<ExternalChannelDto> {
    const now = new Date();
    const id = randomUUID();
    const name = input.name.trim();
    const enabled = input.enabled ?? true;
    await this.db.insert(botsChannels).values({
      id, userId: input.userId, provider: input.provider, name,
      encryptedCredentials: input.encryptedCredentials, credentialHint: input.credentialHint,
      enabled, status: 'disconnected', lastError: null, cursor: null, deletedAt: null,
      createdAt: now, updatedAt: now,
    });
    return toExternalChannelDto({
      id, userId: input.userId, provider: input.provider, name,
      encryptedCredentials: input.encryptedCredentials, credentialHint: input.credentialHint,
      enabled, status: 'disconnected', lastError: null, cursor: null, deletedAt: null,
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
    }, []);
  }

  async updateChannel(channelId: string, userId: string, patch: UpdateChannelPatch): Promise<ExternalChannelDto | null> {
    const existing = await this.findChannelByIdForUser(channelId, userId);
    if (!existing) return null;
    await this.db.update(botsChannels).set({
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.encryptedCredentials !== undefined ? { encryptedCredentials: patch.encryptedCredentials } : {}),
      ...(patch.credentialHint !== undefined ? { credentialHint: patch.credentialHint } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      updatedAt: new Date(),
    }).where(and(eq(botsChannels.id, channelId), eq(botsChannels.userId, userId), isNull(botsChannels.deletedAt)));
    const updated = await this.findChannelByIdForUser(channelId, userId);
    if (!updated) return null;
    return toExternalChannelDto(updated, await this.listBindingsByChannelId(channelId));
  }

  async deleteChannel(channelId: string, userId: string, now = new Date()): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [res] = await tx.update(botsChannels)
        .set({ enabled: false, status: 'disconnected', deletedAt: now, updatedAt: now })
        .where(and(eq(botsChannels.id, channelId), eq(botsChannels.userId, userId), isNull(botsChannels.deletedAt)));
      if (res.affectedRows === 0) return false;
      const bindingRows = await tx
        .select({ id: botsChannelBindings.id })
        .from(botsChannelBindings)
        .where(eq(botsChannelBindings.channelId, channelId));
      await tx.delete(botsChannelBindings).where(eq(botsChannelBindings.channelId, channelId));
      await tx.delete(botsChannelPairingCodes).where(eq(botsChannelPairingCodes.channelId, channelId));
      if (bindingRows.length > 0) {
        await clearDigestBindingReferencesTx(
          tx,
          userId,
          bindingRows.map((row) => row.id),
          now,
        );
      }
      return true;
    });
  }

  async updateChannelStatus(channelId: string, status: ChannelStatus, lastError: string | null = null): Promise<ExternalChannelRecord | null> {
    await this.db.update(botsChannels)
      .set({ status, lastError, updatedAt: new Date() })
      .where(and(eq(botsChannels.id, channelId), isNull(botsChannels.deletedAt)));
    return this.findChannelById(channelId);
  }

  async updateChannelCursor(channelId: string, cursor: number): Promise<void> {
    await this.db.update(botsChannels)
      .set({ cursor, updatedAt: new Date() })
      .where(and(eq(botsChannels.id, channelId), isNull(botsChannels.deletedAt)));
  }

  async listBindingsByUserId(userId: string): Promise<ChannelBindingDto[]> {
    const rows = await this.db.select().from(botsChannelBindings)
      .where(eq(botsChannelBindings.userId, userId)).orderBy(asc(botsChannelBindings.createdAt));
    return rows.map(toBindingDto);
  }

  async listBindingsByChannelId(channelId: string): Promise<ChannelBindingDto[]> {
    const rows = await this.db.select().from(botsChannelBindings)
      .where(eq(botsChannelBindings.channelId, channelId)).orderBy(asc(botsChannelBindings.createdAt));
    return rows.map(toBindingDto);
  }

  async listBindingsByTarget(targetType: ChannelTargetType, targetId: string, userId: string): Promise<ChannelBindingDto[]> {
    const rows = await this.db.select().from(botsChannelBindings)
      .where(and(eq(botsChannelBindings.userId, userId), eq(botsChannelBindings.targetType, targetType), eq(botsChannelBindings.targetId, targetId)))
      .orderBy(asc(botsChannelBindings.createdAt));
    return rows.map(toBindingDto);
  }

  async findBindingByIdForUser(bindingId: string, userId: string): Promise<ChannelBindingDto | null> {
    const rows = await this.db.select().from(botsChannelBindings)
      .where(and(eq(botsChannelBindings.id, bindingId), eq(botsChannelBindings.userId, userId))).limit(1);
    return rows[0] ? toBindingDto(rows[0]) : null;
  }

  async findBindingByChannelChat(channelId: string, externalChatId: string): Promise<ChannelBindingDto | null> {
    const rows = await this.db.select().from(botsChannelBindings)
      .where(and(eq(botsChannelBindings.channelId, channelId), eq(botsChannelBindings.externalChatId, externalChatId))).limit(1);
    return rows[0] ? toBindingDto(rows[0]) : null;
  }

  async updateBinding(
    bindingId: string,
    userId: string,
    patch: UpdateChannelBindingPatch,
  ): Promise<ChannelBindingDto | null> {
    const updates: Partial<typeof botsChannelBindings.$inferInsert> = {
      ...(patch.notifyProactive !== undefined ? { notifyProactive: patch.notifyProactive } : {}),
      ...(patch.inboundOnly !== undefined ? { inboundOnly: patch.inboundOnly } : {}),
      ...(patch.preferredMachineId !== undefined ? { preferredMachineId: patch.preferredMachineId } : {}),
    };
    if (Object.keys(updates).length === 0) {
      return this.findBindingByIdForUser(bindingId, userId);
    }
    const [res] = await this.db.update(botsChannelBindings)
      .set({ ...updates, updatedAt: new Date() })
      .where(and(eq(botsChannelBindings.id, bindingId), eq(botsChannelBindings.userId, userId)));
    return res.affectedRows === 0 ? null : this.findBindingByIdForUser(bindingId, userId);
  }

  async deleteBinding(bindingId: string, userId: string): Promise<ChannelBindingDto | null> {
    return this.db.transaction(async (tx) => {
      const rows = await tx.select().from(botsChannelBindings)
        .where(and(eq(botsChannelBindings.id, bindingId), eq(botsChannelBindings.userId, userId))).limit(1);
      if (!rows[0]) return null;
      await tx.delete(botsChannelBindings).where(eq(botsChannelBindings.id, bindingId));
      await clearDigestBindingReferencesTx(tx, userId, [bindingId], new Date());
      return toBindingDto(rows[0]);
    });
  }

  async createPairingCode(input: CreatePairingCodeInput): Promise<ChannelPairingCodeDto> {
    const now = input.now ?? new Date();
    const expiresAt = new Date(now.getTime() + (input.ttlMs ?? CHANNEL_PAIRING_CODE_TTL_MS));
    const notifyProactive = input.notifyProactive ?? false;
    const inboundOnly = input.inboundOnly ?? false;
    return this.db.transaction(async (tx) => {
      const [countRow] = await tx.select({ total: count() }).from(botsChannelPairingCodes)
        .where(and(eq(botsChannelPairingCodes.userId, input.userId), isNull(botsChannelPairingCodes.consumedAt), gt(botsChannelPairingCodes.expiresAt, now)));
      if (Number(countRow?.total ?? 0) >= CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER) {
        throw new PairingCodeLimitExceededError();
      }
      const chRows = await tx.select({ id: botsChannels.id }).from(botsChannels)
        .where(and(eq(botsChannels.id, input.channelId), eq(botsChannels.userId, input.userId), isNull(botsChannels.deletedAt))).limit(1);
      if (!chRows[0]) throw new PairingCodeInvalidError('channel_mismatch', 'Channel not found for user');
      if (!(await targetExistsTx(tx, input.targetType, input.targetId, input.userId))) {
        throw new PairingCodeInvalidError('target_missing', 'Pairing target does not exist');
      }
      const code = generatePairingCode();
      await tx.insert(botsChannelPairingCodes).values({
        codeHash: hashPairingCode(code), userId: input.userId, channelId: input.channelId,
        targetType: input.targetType, targetId: input.targetId, notifyProactive, inboundOnly,
        expiresAt, consumedAt: null, createdAt: now,
      });
      return {
        code, channelId: input.channelId, targetType: input.targetType,
        targetId: input.targetId, notifyProactive, inboundOnly, expiresAt: expiresAt.toISOString(),
      };
    });
  }

  async consumePairingCodeAndUpsertBinding(input: ConsumePairingCodeInput): Promise<ChannelBindingDto> {
    const now = input.now ?? new Date();
    const codeHash = hashPairingCode(input.code);
    return this.db.transaction(async (tx) => {
      const [entry] = await tx.select().from(botsChannelPairingCodes)
        .where(eq(botsChannelPairingCodes.codeHash, codeHash)).limit(1);
      if (!entry) throw new PairingCodeInvalidError('not_found', 'Pairing code not found');
      if (entry.channelId !== input.channelId) throw new PairingCodeInvalidError('channel_mismatch', 'Pairing code does not belong to this channel');
      if (entry.consumedAt !== null) throw new PairingCodeInvalidError('consumed', 'Pairing code has already been used');
      if (entry.expiresAt.getTime() <= now.getTime()) throw new PairingCodeInvalidError('expired', 'Pairing code has expired');
      if (!(await targetExistsTx(tx, entry.targetType as ChannelTargetType, entry.targetId, entry.userId))) {
        throw new PairingCodeInvalidError('target_missing', 'Pairing target no longer exists');
      }

      const [consumeRes] = await tx.update(botsChannelPairingCodes).set({ consumedAt: now })
        .where(and(eq(botsChannelPairingCodes.codeHash, codeHash), isNull(botsChannelPairingCodes.consumedAt), gt(botsChannelPairingCodes.expiresAt, now)));
      if (consumeRes.affectedRows === 0) throw new PairingCodeInvalidError('consumed', 'Pairing code has already been used');

      const [existing] = await tx.select().from(botsChannelBindings)
        .where(and(eq(botsChannelBindings.channelId, input.channelId), eq(botsChannelBindings.externalChatId, input.externalChatId))).limit(1);
      if (existing && existing.userId !== entry.userId) {
        throw new PairingCodeInvalidError('cross_user_conflict', 'This chat is already bound to another account');
      }

      if (existing) {
        await tx.update(botsChannelBindings).set({
          externalChatType: input.externalChatType, externalChatTitle: input.externalChatTitle ?? null,
          ownerExternalUserId: input.senderId, targetType: entry.targetType, targetId: entry.targetId,
          notifyProactive: entry.notifyProactive, inboundOnly: entry.inboundOnly,
          preferredMachineId: null, updatedAt: now,
        }).where(eq(botsChannelBindings.id, existing.id));
        return {
          ...toBindingDto(existing), externalChatType: input.externalChatType,
          externalChatTitle: input.externalChatTitle ?? null, ownerExternalUserId: input.senderId,
          targetType: entry.targetType as ChannelTargetType, targetId: entry.targetId,
          notifyProactive: entry.notifyProactive, inboundOnly: entry.inboundOnly,
          preferredMachineId: null, updatedAt: now.toISOString(),
        };
      }

      const id = randomUUID();
      await tx.insert(botsChannelBindings).values({
        id, channelId: input.channelId, userId: entry.userId,
        externalChatId: input.externalChatId, externalChatType: input.externalChatType,
        externalChatTitle: input.externalChatTitle ?? null, ownerExternalUserId: input.senderId,
        targetType: entry.targetType, targetId: entry.targetId, notifyProactive: entry.notifyProactive,
        inboundOnly: entry.inboundOnly, preferredMachineId: null,
        createdAt: now, updatedAt: now,
      });
      return {
        id, channelId: input.channelId, userId: entry.userId,
        externalChatId: input.externalChatId, externalChatType: input.externalChatType,
        externalChatTitle: input.externalChatTitle ?? null, ownerExternalUserId: input.senderId,
        targetType: entry.targetType as ChannelTargetType, targetId: entry.targetId,
        notifyProactive: entry.notifyProactive, inboundOnly: entry.inboundOnly,
        preferredMachineId: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
      };
    });
  }

  async cascadeDeleteBindingsByTarget(targetType: ChannelTargetType, targetId: string, userId: string): Promise<ChannelBindingDto[]> {
    return this.db.transaction(async (tx) => {
      const rows = await tx.select().from(botsChannelBindings).where(
        and(eq(botsChannelBindings.userId, userId), eq(botsChannelBindings.targetType, targetType), eq(botsChannelBindings.targetId, targetId)),
      );
      if (rows.length === 0) return [];
      await cascadeDeleteChannelBindingsByTargetTx(tx, targetType, targetId, userId);
      return rows.map(toBindingDto);
    });
  }
}

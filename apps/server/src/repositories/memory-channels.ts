import { randomUUID } from 'node:crypto';
import type {
  ChannelBindingDto,
  ChannelPairingCodeDto,
  ChannelStatus,
  ChannelTargetType,
  ExternalChannelDto,
} from '@bots/protocol';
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

interface StoredPairingCode {
  readonly codeHash: string;
  readonly userId: string;
  readonly channelId: string;
  readonly targetType: ChannelTargetType;
  readonly targetId: string;
  readonly notifyProactive: boolean;
  readonly inboundOnly: boolean;
  readonly expiresAt: Date;
  consumedAt: Date | null;
  readonly createdAt: Date;
}

export class InMemoryChannelStore implements ChannelStore {
  private readonly channelsById = new Map<string, ExternalChannelRecord>();
  private readonly bindingsById = new Map<string, ChannelBindingDto>();
  private readonly pairingByHash = new Map<string, StoredPairingCode>();

  constructor(
    private readonly hasActiveTarget: (
      targetType: ChannelTargetType,
      targetId: string,
      userId: string,
    ) => boolean,
    private readonly onBindingsDeleted?: (
      userId: string,
      bindingIds: readonly string[],
      now: Date,
    ) => Promise<void> | void,
  ) {}

  async listChannelsByUserId(userId: string): Promise<ExternalChannelDto[]> {
    const records = await this.listChannelRecordsByUserId(userId);
    const bindings = await this.listBindingsByUserId(userId);
    const byChannel = new Map<string, ChannelBindingDto[]>();
    for (const b of bindings) {
      const list = byChannel.get(b.channelId) ?? [];
      list.push(b);
      byChannel.set(b.channelId, list);
    }
    return records.map((r) => toExternalChannelDto(r, byChannel.get(r.id) ?? []));
  }

  async listChannelRecordsByUserId(
    userId: string,
  ): Promise<ExternalChannelRecord[]> {
    return Array.from(this.channelsById.values())
      .filter((c) => c.userId === userId && c.deletedAt === null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((c) => ({ ...c }));
  }

  async listEnabledChannelRecords(): Promise<ExternalChannelRecord[]> {
    return Array.from(this.channelsById.values())
      .filter((c) => c.enabled && c.deletedAt === null)
      .map((c) => ({ ...c }));
  }

  async findChannelById(
    channelId: string,
  ): Promise<ExternalChannelRecord | null> {
    const found = this.channelsById.get(channelId);
    if (!found || found.deletedAt !== null) return null;
    return { ...found };
  }

  async findChannelByIdForUser(
    channelId: string,
    userId: string,
  ): Promise<ExternalChannelRecord | null> {
    const found = this.channelsById.get(channelId);
    if (!found || found.userId !== userId || found.deletedAt !== null) {
      return null;
    }
    return { ...found };
  }

  async createChannel(input: CreateChannelInput): Promise<ExternalChannelDto> {
    const nowIso = new Date().toISOString();
    const record: ExternalChannelRecord = {
      id: randomUUID(),
      userId: input.userId,
      provider: input.provider,
      name: input.name.trim(),
      encryptedCredentials: input.encryptedCredentials,
      credentialHint: input.credentialHint,
      enabled: input.enabled ?? true,
      status: 'disconnected',
      lastError: null,
      cursor: null,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.channelsById.set(record.id, record);
    return toExternalChannelDto(record, []);
  }

  async updateChannel(
    channelId: string,
    userId: string,
    patch: UpdateChannelPatch,
  ): Promise<ExternalChannelDto | null> {
    const existing = this.channelsById.get(channelId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }
    const updated: ExternalChannelRecord = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.encryptedCredentials !== undefined
        ? { encryptedCredentials: patch.encryptedCredentials }
        : {}),
      ...(patch.credentialHint !== undefined
        ? { credentialHint: patch.credentialHint }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.channelsById.set(channelId, updated);
    const bindings = await this.listBindingsByChannelId(channelId);
    return toExternalChannelDto(updated, bindings);
  }

  async deleteChannel(
    channelId: string,
    userId: string,
    now = new Date(),
  ): Promise<boolean> {
    const existing = this.channelsById.get(channelId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return false;
    }
    this.channelsById.set(channelId, {
      ...existing,
      enabled: false,
      status: 'disconnected',
      deletedAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    const deletedBindingIds: string[] = [];
    for (const [id, b] of this.bindingsById.entries()) {
      if (b.channelId === channelId) {
        this.bindingsById.delete(id);
        deletedBindingIds.push(id);
      }
    }
    for (const [hash, p] of this.pairingByHash.entries()) {
      if (p.channelId === channelId) this.pairingByHash.delete(hash);
    }
    if (deletedBindingIds.length > 0) {
      await this.onBindingsDeleted?.(userId, deletedBindingIds, now);
    }
    return true;
  }

  async updateChannelStatus(
    channelId: string,
    status: ChannelStatus,
    lastError: string | null = null,
  ): Promise<ExternalChannelRecord | null> {
    const existing = this.channelsById.get(channelId);
    if (!existing || existing.deletedAt !== null) return null;
    const updated: ExternalChannelRecord = {
      ...existing,
      status,
      lastError,
      updatedAt: new Date().toISOString(),
    };
    this.channelsById.set(channelId, updated);
    return { ...updated };
  }

  async updateChannelCursor(channelId: string, cursor: number): Promise<void> {
    const existing = this.channelsById.get(channelId);
    if (!existing || existing.deletedAt !== null) return;
    this.channelsById.set(channelId, {
      ...existing,
      cursor,
      updatedAt: new Date().toISOString(),
    });
  }

  async listBindingsByUserId(userId: string): Promise<ChannelBindingDto[]> {
    return Array.from(this.bindingsById.values())
      .filter((b) => b.userId === userId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((b) => ({ ...b }));
  }

  async listBindingsByChannelId(
    channelId: string,
  ): Promise<ChannelBindingDto[]> {
    return Array.from(this.bindingsById.values())
      .filter((b) => b.channelId === channelId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((b) => ({ ...b }));
  }

  async listBindingsByTarget(
    targetType: ChannelTargetType,
    targetId: string,
    userId: string,
  ): Promise<ChannelBindingDto[]> {
    return Array.from(this.bindingsById.values())
      .filter(
        (b) =>
          b.userId === userId &&
          b.targetType === targetType &&
          b.targetId === targetId,
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((b) => ({ ...b }));
  }

  async findBindingByIdForUser(
    bindingId: string,
    userId: string,
  ): Promise<ChannelBindingDto | null> {
    const found = this.bindingsById.get(bindingId);
    if (!found || found.userId !== userId) return null;
    return { ...found };
  }

  async findBindingByChannelChat(
    channelId: string,
    externalChatId: string,
  ): Promise<ChannelBindingDto | null> {
    for (const b of this.bindingsById.values()) {
      if (b.channelId === channelId && b.externalChatId === externalChatId) {
        return { ...b };
      }
    }
    return null;
  }

  async updateBinding(
    bindingId: string,
    userId: string,
    patch: UpdateChannelBindingPatch,
  ): Promise<ChannelBindingDto | null> {
    const existing = this.bindingsById.get(bindingId);
    if (!existing || existing.userId !== userId) return null;
    const updated: ChannelBindingDto = {
      ...existing,
      ...(patch.notifyProactive !== undefined
        ? { notifyProactive: patch.notifyProactive }
        : {}),
      ...(patch.inboundOnly !== undefined
        ? { inboundOnly: patch.inboundOnly }
        : {}),
      ...(patch.preferredMachineId !== undefined
        ? { preferredMachineId: patch.preferredMachineId }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    this.bindingsById.set(bindingId, updated);
    return { ...updated };
  }

  clearPreferredMachine(userId: string, machineId: string): number {
    let cleared = 0;
    const nowIso = new Date().toISOString();
    for (const [id, b] of this.bindingsById.entries()) {
      if (b.userId === userId && b.preferredMachineId === machineId) {
        this.bindingsById.set(id, {
          ...b,
          preferredMachineId: null,
          updatedAt: nowIso,
        });
        cleared += 1;
      }
    }
    return cleared;
  }

  async deleteBinding(
    bindingId: string,
    userId: string,
  ): Promise<ChannelBindingDto | null> {
    const existing = this.bindingsById.get(bindingId);
    if (!existing || existing.userId !== userId) return null;
    this.bindingsById.delete(bindingId);
    await this.onBindingsDeleted?.(userId, [bindingId], new Date());
    return { ...existing };
  }

  async createPairingCode(
    input: CreatePairingCodeInput,
  ): Promise<ChannelPairingCodeDto> {
    const now = input.now ?? new Date();
    const activeCount = Array.from(this.pairingByHash.values()).filter(
      (p) =>
        p.userId === input.userId &&
        p.consumedAt === null &&
        p.expiresAt.getTime() > now.getTime(),
    ).length;
    if (activeCount >= CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER) {
      throw new PairingCodeLimitExceededError();
    }
    const channel = this.channelsById.get(input.channelId);
    if (
      !channel ||
      channel.userId !== input.userId ||
      channel.deletedAt !== null
    ) {
      throw new PairingCodeInvalidError(
        'channel_mismatch',
        'Channel not found for user',
      );
    }
    if (!this.hasActiveTarget(input.targetType, input.targetId, input.userId)) {
      throw new PairingCodeInvalidError(
        'target_missing',
        'Pairing target does not exist',
      );
    }

    let code = generatePairingCode();
    let codeHash = hashPairingCode(code);
    while (this.pairingByHash.has(codeHash)) {
      code = generatePairingCode();
      codeHash = hashPairingCode(code);
    }
    const expiresAt = new Date(
      now.getTime() + (input.ttlMs ?? CHANNEL_PAIRING_CODE_TTL_MS),
    );
    const notifyProactive = input.notifyProactive ?? false;
    const inboundOnly = input.inboundOnly ?? false;
    this.pairingByHash.set(codeHash, {
      codeHash,
      userId: input.userId,
      channelId: input.channelId,
      targetType: input.targetType,
      targetId: input.targetId,
      notifyProactive,
      inboundOnly,
      expiresAt,
      consumedAt: null,
      createdAt: now,
    });
    return {
      code,
      channelId: input.channelId,
      targetType: input.targetType,
      targetId: input.targetId,
      notifyProactive,
      inboundOnly,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async consumePairingCodeAndUpsertBinding(
    input: ConsumePairingCodeInput,
  ): Promise<ChannelBindingDto> {
    const now = input.now ?? new Date();
    const codeHash = hashPairingCode(input.code);
    const entry = this.pairingByHash.get(codeHash);
    if (!entry) {
      throw new PairingCodeInvalidError('not_found', 'Pairing code not found');
    }
    if (entry.channelId !== input.channelId) {
      throw new PairingCodeInvalidError(
        'channel_mismatch',
        'Pairing code does not belong to this channel',
      );
    }
    if (entry.consumedAt !== null) {
      throw new PairingCodeInvalidError(
        'consumed',
        'Pairing code has already been used',
      );
    }
    if (entry.expiresAt.getTime() <= now.getTime()) {
      throw new PairingCodeInvalidError('expired', 'Pairing code has expired');
    }
    if (!this.hasActiveTarget(entry.targetType, entry.targetId, entry.userId)) {
      throw new PairingCodeInvalidError(
        'target_missing',
        'Pairing target no longer exists',
      );
    }

    const existing = Array.from(this.bindingsById.values()).find(
      (b) =>
        b.channelId === input.channelId &&
        b.externalChatId === input.externalChatId,
    );
    if (existing && existing.userId !== entry.userId) {
      throw new PairingCodeInvalidError(
        'cross_user_conflict',
        'This chat is already bound to another account',
      );
    }

    // Consume atomically in the synchronous turn before returning
    entry.consumedAt = now;
    const nowIso = now.toISOString();
    const binding: ChannelBindingDto = existing
      ? {
          ...existing,
          externalChatType: input.externalChatType,
          externalChatTitle: input.externalChatTitle ?? null,
          ownerExternalUserId: input.senderId,
          targetType: entry.targetType,
          targetId: entry.targetId,
          notifyProactive: entry.notifyProactive,
          inboundOnly: entry.inboundOnly,
          preferredMachineId: null,
          updatedAt: nowIso,
        }
      : {
          id: randomUUID(),
          channelId: input.channelId,
          userId: entry.userId,
          externalChatId: input.externalChatId,
          externalChatType: input.externalChatType,
          externalChatTitle: input.externalChatTitle ?? null,
          ownerExternalUserId: input.senderId,
          targetType: entry.targetType,
          targetId: entry.targetId,
          notifyProactive: entry.notifyProactive,
          inboundOnly: entry.inboundOnly,
          preferredMachineId: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
    this.bindingsById.set(binding.id, binding);
    return { ...binding };
  }

  async cascadeDeleteBindingsByTarget(
    targetType: ChannelTargetType,
    targetId: string,
    userId: string,
  ): Promise<ChannelBindingDto[]> {
    const removed: ChannelBindingDto[] = [];
    for (const [id, b] of this.bindingsById.entries()) {
      if (
        b.userId === userId &&
        b.targetType === targetType &&
        b.targetId === targetId
      ) {
        this.bindingsById.delete(id);
        removed.push({ ...b });
      }
    }
    if (removed.length > 0) {
      await this.onBindingsDeleted?.(
        userId,
        removed.map((b) => b.id),
        new Date(),
      );
    }
    return removed;
  }
}

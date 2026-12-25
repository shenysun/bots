import {
  truncateDigestError,
  type ClaimDueDigestInput,
  type DigestSettingsRecord,
  type DigestSettingsStore,
  type RecordDigestDeliveryOutcomeInput,
  type UpsertDigestSettingsInput,
} from './digest-types.js';

export class InMemoryDigestSettingsStore implements DigestSettingsStore {
  private readonly recordsByUserId = new Map<string, DigestSettingsRecord>();

  async getByUserId(userId: string): Promise<DigestSettingsRecord | null> {
    const found = this.recordsByUserId.get(userId);
    return found ? { ...found } : null;
  }

  async upsertByUserId(
    userId: string,
    input: UpsertDigestSettingsInput,
  ): Promise<DigestSettingsRecord> {
    const existing = this.recordsByUserId.get(userId);
    const nowIso = (input.now ?? new Date()).toISOString();
    const next: DigestSettingsRecord = {
      userId,
      enabled: input.enabled,
      deliveryTimeLocal: input.deliveryTimeLocal,
      timezone: input.timezone,
      lookbackHours: input.lookbackHours,
      skipIfEmpty: input.skipIfEmpty,
      channelBindingId: input.channelBindingId,
      nextDeliveryAt: input.nextDeliveryAt
        ? input.nextDeliveryAt.toISOString()
        : null,
      lastDeliveredAt:
        input.lastDeliveredAt !== undefined
          ? input.lastDeliveredAt
            ? input.lastDeliveredAt.toISOString()
            : null
          : (existing?.lastDeliveredAt ?? null),
      lastError:
        input.lastError !== undefined
          ? truncateDigestError(input.lastError)
          : (existing?.lastError ?? null),
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.recordsByUserId.set(userId, next);
    return { ...next };
  }

  async listDue(now: Date, limit = 50): Promise<DigestSettingsRecord[]> {
    const nowMs = now.getTime();
    const boundedLimit = Math.max(1, limit);
    return Array.from(this.recordsByUserId.values())
      .filter(
        (record) =>
          record.enabled &&
          record.nextDeliveryAt !== null &&
          new Date(record.nextDeliveryAt).getTime() <= nowMs,
      )
      .sort(
        (a, b) =>
          new Date(a.nextDeliveryAt!).getTime() -
            new Date(b.nextDeliveryAt!).getTime() ||
          a.userId.localeCompare(b.userId),
      )
      .slice(0, boundedLimit)
      .map((record) => ({ ...record }));
  }

  async claimDue(
    input: ClaimDueDigestInput,
  ): Promise<DigestSettingsRecord | null> {
    const existing = this.recordsByUserId.get(input.userId);
    if (!existing || !existing.enabled || existing.nextDeliveryAt === null) {
      return null;
    }
    if (
      new Date(existing.nextDeliveryAt).getTime() !==
      input.expectedNextDeliveryAt.getTime()
    ) {
      return null;
    }
    const updated: DigestSettingsRecord = {
      ...existing,
      nextDeliveryAt: input.nextDeliveryAt
        ? input.nextDeliveryAt.toISOString()
        : null,
      updatedAt: input.now.toISOString(),
    };
    this.recordsByUserId.set(input.userId, updated);
    return { ...updated };
  }

  async recordDeliveryOutcome(
    userId: string,
    input: RecordDigestDeliveryOutcomeInput,
  ): Promise<DigestSettingsRecord | null> {
    const existing = this.recordsByUserId.get(userId);
    if (!existing) {
      return null;
    }
    const nowIso = (input.now ?? new Date()).toISOString();
    const updated: DigestSettingsRecord = {
      ...existing,
      ...(input.lastDeliveredAt !== undefined
        ? {
            lastDeliveredAt: input.lastDeliveredAt
              ? input.lastDeliveredAt.toISOString()
              : null,
          }
        : {}),
      lastError: truncateDigestError(input.lastError),
      updatedAt: nowIso,
    };
    this.recordsByUserId.set(userId, updated);
    return { ...updated };
  }

  async clearBindingReferences(
    userId: string,
    bindingIds: readonly string[],
    now: Date = new Date(),
  ): Promise<number> {
    if (bindingIds.length === 0) {
      return 0;
    }
    const existing = this.recordsByUserId.get(userId);
    if (
      !existing ||
      existing.channelBindingId === null ||
      !bindingIds.includes(existing.channelBindingId)
    ) {
      return 0;
    }
    this.recordsByUserId.set(userId, {
      ...existing,
      channelBindingId: null,
      enabled: false,
      nextDeliveryAt: null,
      updatedAt: now.toISOString(),
    });
    return 1;
  }
}

import {
  DIGEST_SETTINGS_DEFAULTS,
  type DigestSettingsDto,
} from '@bots/protocol';

export const DIGEST_ERROR_MAX_LENGTH = 500;

export function truncateDigestError(
  value: string | null | undefined,
): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.slice(0, DIGEST_ERROR_MAX_LENGTH);
}

export interface DigestSettingsRecord {
  readonly userId: string;
  readonly enabled: boolean;
  readonly deliveryTimeLocal: string;
  readonly timezone: string;
  readonly lookbackHours: number;
  readonly skipIfEmpty: boolean;
  readonly channelBindingId: string | null;
  readonly nextDeliveryAt: string | null;
  readonly lastDeliveredAt: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertDigestSettingsInput {
  readonly enabled: boolean;
  readonly deliveryTimeLocal: string;
  readonly timezone: string;
  readonly lookbackHours: number;
  readonly skipIfEmpty: boolean;
  readonly channelBindingId: string | null;
  readonly nextDeliveryAt: Date | null;
  readonly lastDeliveredAt?: Date | null;
  readonly lastError?: string | null;
  readonly now?: Date;
}

export interface ClaimDueDigestInput {
  readonly userId: string;
  readonly expectedNextDeliveryAt: Date;
  readonly nextDeliveryAt: Date | null;
  readonly now: Date;
}

export interface RecordDigestDeliveryOutcomeInput {
  readonly lastDeliveredAt?: Date | null;
  readonly lastError: string | null;
  readonly now?: Date;
}

export function toDigestSettingsDto(
  record: DigestSettingsRecord | null,
  schedulerEnabled: boolean,
): DigestSettingsDto {
  if (!record) {
    return {
      ...DIGEST_SETTINGS_DEFAULTS,
      schedulerEnabled,
    };
  }
  return {
    enabled: record.enabled,
    schedulerEnabled,
    deliveryTimeLocal: record.deliveryTimeLocal,
    timezone: record.timezone,
    lookbackHours: record.lookbackHours,
    skipIfEmpty: record.skipIfEmpty,
    channelBindingId: record.channelBindingId,
    nextDeliveryAt: record.nextDeliveryAt,
    lastDeliveredAt: record.lastDeliveredAt,
    lastError: record.lastError,
  };
}

export interface DigestSettingsStore {
  getByUserId(userId: string): Promise<DigestSettingsRecord | null>;
  upsertByUserId(
    userId: string,
    input: UpsertDigestSettingsInput,
  ): Promise<DigestSettingsRecord>;
  listDue(now: Date, limit?: number): Promise<DigestSettingsRecord[]>;
  claimDue(input: ClaimDueDigestInput): Promise<DigestSettingsRecord | null>;
  recordDeliveryOutcome(
    userId: string,
    input: RecordDigestDeliveryOutcomeInput,
  ): Promise<DigestSettingsRecord | null>;
  clearBindingReferences(
    userId: string,
    bindingIds: readonly string[],
    now?: Date,
  ): Promise<number>;
}

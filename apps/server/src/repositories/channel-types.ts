import { createHash, randomBytes } from 'node:crypto';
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
  CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER,
  CHANNEL_PAIRING_CODE_TTL_MS,
} from '@bots/protocol';
import {
  decryptConnectorSecretJson,
  encryptConnectorSecretJson,
} from '../connectors/crypto.js';

export {
  CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER,
  CHANNEL_PAIRING_CODE_TTL_MS,
};

export interface ChannelCredentialsPayload {
  readonly botToken: string;
}

export interface ExternalChannelRecord {
  readonly id: string;
  readonly userId: string;
  readonly provider: ChannelProvider;
  readonly name: string;
  readonly encryptedCredentials: string;
  readonly credentialHint: string;
  readonly enabled: boolean;
  readonly status: ChannelStatus;
  readonly lastError: string | null;
  readonly cursor: number | null;
  readonly deletedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateChannelInput {
  readonly userId: string;
  readonly provider: ChannelProvider;
  readonly name: string;
  readonly encryptedCredentials: string;
  readonly credentialHint: string;
  readonly enabled?: boolean;
}

export interface UpdateChannelPatch {
  readonly name?: string;
  readonly encryptedCredentials?: string;
  readonly credentialHint?: string;
  readonly enabled?: boolean;
}

export interface CreatePairingCodeInput {
  readonly userId: string;
  readonly channelId: string;
  readonly targetType: ChannelTargetType;
  readonly targetId: string;
  readonly notifyProactive?: boolean;
  readonly inboundOnly?: boolean;
  readonly now?: Date;
  readonly ttlMs?: number;
}

export interface UpdateChannelBindingPatch {
  readonly notifyProactive?: boolean;
  readonly inboundOnly?: boolean;
  readonly preferredMachineId?: string | null;
}

export interface ConsumePairingCodeInput {
  readonly channelId: string;
  readonly code: string;
  readonly externalChatId: string;
  readonly externalChatType: ChannelExternalChatType;
  readonly externalChatTitle?: string | null;
  readonly senderId: string;
  readonly now?: Date;
}

export class PairingCodeLimitExceededError extends Error {
  constructor(limit = CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER) {
    super(`Maximum of ${limit} active pairing codes per user exceeded`);
    this.name = 'PairingCodeLimitExceededError';
  }
}

export type PairingCodeFailureReason =
  | 'not_found'
  | 'expired'
  | 'consumed'
  | 'channel_mismatch'
  | 'target_missing'
  | 'cross_user_conflict';

export class PairingCodeInvalidError extends Error {
  constructor(
    readonly reason: PairingCodeFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'PairingCodeInvalidError';
  }
}

export function encryptChannelCredentials(
  payload: ChannelCredentialsPayload,
  key: Buffer,
): string {
  return encryptConnectorSecretJson(payload, key);
}

export function decryptChannelCredentials(
  ciphertext: string,
  key: Buffer,
): ChannelCredentialsPayload | null {
  return decryptConnectorSecretJson<ChannelCredentialsPayload>(ciphertext, key);
}

export function maskChannelCredential(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (trimmed.length <= 8) {
    return '****';
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function hashPairingCode(code: string): string {
  return createHash('sha256')
    .update(code.trim().toUpperCase(), 'utf8')
    .digest('hex');
}

const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generatePairingCode(length = 8): string {
  const bytes = randomBytes(length);
  let code = '';
  for (let i = 0; i < length; i++) {
    code += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length];
  }
  return code;
}

export function toExternalChannelDto(
  record: ExternalChannelRecord,
  bindings: readonly ChannelBindingDto[],
): ExternalChannelDto {
  return {
    id: record.id,
    userId: record.userId,
    provider: record.provider,
    name: record.name,
    credentialHint: record.credentialHint,
    enabled: record.enabled,
    status: record.status,
    lastError: record.lastError,
    bindings: bindings.map((b) => ({ ...b })),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export interface ChannelStore {
  listChannelsByUserId(userId: string): Promise<ExternalChannelDto[]>;
  listChannelRecordsByUserId(userId: string): Promise<ExternalChannelRecord[]>;
  listEnabledChannelRecords(): Promise<ExternalChannelRecord[]>;
  findChannelById(channelId: string): Promise<ExternalChannelRecord | null>;
  findChannelByIdForUser(
    channelId: string,
    userId: string,
  ): Promise<ExternalChannelRecord | null>;
  createChannel(input: CreateChannelInput): Promise<ExternalChannelDto>;
  updateChannel(
    channelId: string,
    userId: string,
    patch: UpdateChannelPatch,
  ): Promise<ExternalChannelDto | null>;
  deleteChannel(
    channelId: string,
    userId: string,
    now?: Date,
  ): Promise<boolean>;
  updateChannelStatus(
    channelId: string,
    status: ChannelStatus,
    lastError?: string | null,
  ): Promise<ExternalChannelRecord | null>;
  updateChannelCursor(channelId: string, cursor: number): Promise<void>;

  listBindingsByUserId(userId: string): Promise<ChannelBindingDto[]>;
  listBindingsByChannelId(channelId: string): Promise<ChannelBindingDto[]>;
  listBindingsByTarget(
    targetType: ChannelTargetType,
    targetId: string,
    userId: string,
  ): Promise<ChannelBindingDto[]>;
  findBindingByIdForUser(
    bindingId: string,
    userId: string,
  ): Promise<ChannelBindingDto | null>;
  findBindingByChannelChat(
    channelId: string,
    externalChatId: string,
  ): Promise<ChannelBindingDto | null>;
  updateBinding(
    bindingId: string,
    userId: string,
    patch: UpdateChannelBindingPatch,
  ): Promise<ChannelBindingDto | null>;
  deleteBinding(
    bindingId: string,
    userId: string,
  ): Promise<ChannelBindingDto | null>;

  createPairingCode(
    input: CreatePairingCodeInput,
  ): Promise<ChannelPairingCodeDto>;
  consumePairingCodeAndUpsertBinding(
    input: ConsumePairingCodeInput,
  ): Promise<ChannelBindingDto>;

  cascadeDeleteBindingsByTarget(
    targetType: ChannelTargetType,
    targetId: string,
    userId: string,
  ): Promise<ChannelBindingDto[]>;
}

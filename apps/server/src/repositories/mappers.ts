import {
  ExecutionSecretTargetScopeSchema,
  McpConnectorApprovalModeSchema,
  McpConnectorTransportSchema,
  ModelTierSchema,
  TargetPreferenceSchema,
  type BotDto,
  type ExecutionSecretDto,
  type ExecutionSecretTargetScope,
  type McpConnectorApprovalMode,
  type McpConnectorDto,
  type McpConnectorTransport,
  type ModelTier,
  type SkillDto,
  type TargetPreference,
} from '@bots/protocol';
import type {
  botsBots,
  botsExecutionSecrets,
  botsMcpConnectors,
  botsSkills,
  botsUsers,
} from '../db/schema.js';
import type {
  BotRecord,
  ExecutionSecretRecord,
  McpConnectorRecord,
  UserRecord,
} from './types.js';

export function parseTargetPreference(value: string): TargetPreference {
  const parsed = TargetPreferenceSchema.safeParse(value);
  return parsed.success ? parsed.data : 'auto';
}

export function parseModelTier(value: string | null | undefined): ModelTier | null {
  if (!value) return null;
  const parsed = ModelTierSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function toUserRecord(row: typeof botsUsers.$inferSelect): UserRecord {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.passwordHash,
    displayName: row.displayName,
    routineWriteGuardEnabled: row.routineWriteGuardEnabled,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toBotDto(
  row: typeof botsBots.$inferSelect,
  connectorIds: string[] = [],
  skillIds: string[] = [],
  secretIds: string[] = [],
): BotDto {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    description: row.description,
    avatar: row.avatar,
    systemPrompt: row.systemPrompt,
    memoryNotes: row.memoryNotes,
    executionEnabled: row.executionEnabled,
    webSearchEnabled: row.webSearchEnabled,
    targetPreference: parseTargetPreference(row.targetPreference),
    preferredMachineId: row.preferredMachineId ?? null,
    modelTier: parseModelTier(row.modelTier),
    connectorIds: [...connectorIds],
    skillIds: [...skillIds],
    secretIds: [...secretIds],
    isDefault: row.isDefault,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toBotRecord(
  row: typeof botsBots.$inferSelect,
  connectorIds: string[] = [],
  skillIds: string[] = [],
  secretIds: string[] = [],
): BotRecord {
  return {
    ...toBotDto(row, connectorIds, skillIds, secretIds),
    sdkSessionId: row.sdkSessionId ?? null,
  };
}

export function toSkillDto(
  row: typeof botsSkills.$inferSelect,
  mountedBotIds: string[] = [],
): SkillDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    content: row.content,
    mountedBotIds: [...mountedBotIds],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function parseTransport(value: string): McpConnectorTransport {
  const parsed = McpConnectorTransportSchema.safeParse(value);
  return parsed.success ? parsed.data : 'http';
}

function parseApprovalMode(value: string): McpConnectorApprovalMode {
  const parsed = McpConnectorApprovalModeSchema.safeParse(value);
  return parsed.success ? parsed.data : 'write_only';
}

function parseHeaderKeys(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    // Ignore malformed JSON and fall back to empty list.
  }
  return [];
}

function parseAuthType(raw: string): 'headers' | 'oauth2' {
  return raw === 'oauth2' ? 'oauth2' : 'headers';
}

function parseOAuthStatus(
  raw: string,
): 'none' | 'pending' | 'connected' | 'expired' | 'error' {
  if (
    raw === 'pending' ||
    raw === 'connected' ||
    raw === 'expired' ||
    raw === 'error'
  ) {
    return raw;
  }
  return 'none';
}

export function toMcpConnectorDto(
  row: typeof botsMcpConnectors.$inferSelect,
): McpConnectorDto {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    slug: row.slug,
    transport: parseTransport(row.transport),
    url: row.url,
    authType: parseAuthType(row.authType),
    oauthStatus: parseOAuthStatus(row.oauthStatus),
    ...(row.oauthExpiresAt
      ? { oauthExpiresAt: row.oauthExpiresAt.toISOString() }
      : {}),
    headerKeys: parseHeaderKeys(row.headerKeysJson),
    approvalMode: parseApprovalMode(row.approvalMode),
    enabled: row.enabled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toMcpConnectorRecord(
  row: typeof botsMcpConnectors.$inferSelect,
): McpConnectorRecord {
  return {
    ...toMcpConnectorDto(row),
    encryptedHeaders: row.encryptedHeaders,
    encryptedOAuthState: row.encryptedOAuthState ?? '',
  };
}

function parseSecretTargetScope(value: string): ExecutionSecretTargetScope {
  const parsed = ExecutionSecretTargetScopeSchema.safeParse(value);
  return parsed.success ? parsed.data : 'both';
}

export function toExecutionSecretDto(
  row: typeof botsExecutionSecrets.$inferSelect,
): ExecutionSecretDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    targetScope: parseSecretTargetScope(row.targetScope),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toExecutionSecretRecord(
  row: typeof botsExecutionSecrets.$inferSelect,
): ExecutionSecretRecord {
  return {
    ...toExecutionSecretDto(row),
    userId: row.userId,
    encryptedValue: row.encryptedValue,
  };
}

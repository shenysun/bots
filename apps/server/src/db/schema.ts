import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  int,
  longtext,
  mysqlTableCreator,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/mysql-core';

/**
 * ADR-0003: Mandatory global `bots_` prefix for all tables,
 * and `idx_bots_*` / `uq_bots_*` naming for all indexes and unique constraints.
 */
export const botsTable = mysqlTableCreator((name) => `bots_${name}`);

export const botsUsers = botsTable(
  'users',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    email: varchar('email', { length: 255 }).notNull(),
    passwordHash: varchar('password_hash', { length: 255 }).notNull(),
    displayName: varchar('display_name', { length: 100 }).notNull(),
    routineWriteGuardEnabled: boolean('routine_write_guard_enabled').notNull().default(true),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('uq_bots_users_email').on(table.email)],
);

export const botsAuthSessions = botsTable(
  'auth_sessions',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    expiresAt: timestamp('expires_at', { fsp: 3 }).notNull(),
    revokedAt: timestamp('revoked_at', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_auth_sessions_token_hash').on(table.tokenHash),
    index('idx_bots_auth_sessions_user_id').on(table.userId),
  ],
);

export const botsBots = botsTable(
  'bots',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    description: varchar('description', { length: 500 }).notNull(),
    avatar: varchar('avatar', { length: 64 }).notNull(),
    systemPrompt: text('system_prompt').notNull(),
    memoryNotes: text('memory_notes').notNull(),
    executionEnabled: boolean('execution_enabled').notNull().default(true),
    webSearchEnabled: boolean('web_search_enabled').notNull().default(true),
    targetPreference: varchar('target_preference', { length: 32 })
      .notNull()
      .default('auto'),
    preferredMachineId: varchar('preferred_machine_id', { length: 64 }),
    modelTier: varchar('model_tier', { length: 16 }),
    isDefault: boolean('is_default').notNull().default(false),
    sdkSessionId: varchar('sdk_session_id', { length: 128 }),
    archivedAt: timestamp('archived_at', { fsp: 3 }),
    deletedAt: timestamp('deleted_at', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_bots_bots_user_id').on(table.userId),
    index('idx_bots_bots_user_default').on(table.userId, table.isDefault),
  ],
);

export const botsTranscriptEntries = botsTable(
  'transcript_entries',
  {
    id: bigint('id', { mode: 'bigint', unsigned: true })
      .autoincrement()
      .primaryKey(),
    projectKey: varchar('project_key', { length: 512 }).notNull(),
    sessionId: varchar('session_id', { length: 128 }).notNull(),
    subpath: varchar('subpath', { length: 255 }).notNull().default(''),
    entryType: varchar('entry_type', { length: 64 }).notNull(),
    entryKey: varchar('entry_key', { length: 128 }),
    entryJson: longtext('entry_json').notNull(),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_transcript_entries_identity').on(
      table.sessionId,
      table.subpath,
      table.entryKey,
    ),
    index('idx_bots_transcript_entries_session').on(
      table.sessionId,
      table.subpath,
      table.id,
    ),
  ],
);

export const botsCloudSandboxes = botsTable(
  'cloud_sandboxes',
  {
    userId: varchar('user_id', { length: 36 }).primaryKey(),
    sandboxId: varchar('sandbox_id', { length: 128 }).notNull(),
    workspaceRoot: varchar('workspace_root', { length: 255 })
      .notNull()
      .default('/home/user/workspace'),
    status: varchar('status', { length: 32 }).notNull().default('ready'),
    lastActiveAt: timestamp('last_active_at', { fsp: 3 }).notNull().defaultNow(),
    statusUpdatedAt: timestamp('status_updated_at', { fsp: 3 })
      .notNull()
      .defaultNow(),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_cloud_sandboxes_sandbox_id').on(table.sandboxId),
    index('idx_bots_cloud_sandboxes_status').on(table.status),
  ],
);

/**
 * Durable record of one inference turn. A `running` row is the Session's
 * concurrency lock: it only exists while an instance heartbeats it, so a row
 * whose heartbeat went stale belongs to a dead owner and is recovered to
 * `failed`.
 */
export const botsChatRuns = botsTable(
  'chat_runs',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    sessionId: varchar('session_id', { length: 36 }).notNull(),
    botId: varchar('bot_id', { length: 36 }).notNull(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    // Client-chosen idempotency key; null when the sender did not provide one.
    clientMessageId: varchar('client_message_id', { length: 128 }),
    status: varchar('status', { length: 16 }).notNull(),
    ownerInstanceId: varchar('owner_instance_id', { length: 64 }).notNull(),
    heartbeatAt: timestamp('heartbeat_at', { fsp: 3 }).notNull(),
    errorCode: varchar('error_code', { length: 64 }),
    errorMessage: varchar('error_message', { length: 500 }),
    startedAt: timestamp('started_at', { fsp: 3 }).notNull(),
    completedAt: timestamp('completed_at', { fsp: 3 }),
  },
  (table) => [
    uniqueIndex('uq_bots_chat_runs_session_client_msg').on(
      table.sessionId,
      table.clientMessageId,
    ),
    index('idx_bots_chat_runs_session_status').on(table.sessionId, table.status),
    index('idx_bots_chat_runs_status_heartbeat').on(
      table.status,
      table.heartbeatAt,
    ),
    index('idx_bots_chat_runs_user_id').on(table.userId),
  ],
);

export const botsDesktopHosts = botsTable(
  'desktop_hosts',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    machineId: varchar('machine_id', { length: 64 }).notNull(),
    label: varchar('label', { length: 120 }).notNull(),
    platform: varchar('platform', { length: 16 }).notNull(),
    arch: varchar('arch', { length: 32 }).notNull(),
    appVersion: varchar('app_version', { length: 64 }).notNull(),
    remoteUseEnabled: boolean('remote_use_enabled').notNull().default(true),
    lastSeenAt: timestamp('last_seen_at', { fsp: 3 }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_desktop_hosts_user_machine').on(
      table.userId,
      table.machineId,
    ),
    index('idx_bots_desktop_hosts_user_id').on(table.userId),
  ],
);

export const botsGroups = botsTable(
  'groups',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    description: varchar('description', { length: 500 }).notNull().default(''),
    archivedAt: timestamp('archived_at', { fsp: 3 }),
    deletedAt: timestamp('deleted_at', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_bots_groups_user_id').on(table.userId),
  ],
);

export const botsGroupMembers = botsTable(
  'group_members',
  {
    groupId: varchar('group_id', { length: 36 }).notNull(),
    botId: varchar('bot_id', { length: 36 }).notNull(),
    position: int('position').notNull().default(0),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_group_members_group_bot').on(
      table.groupId,
      table.botId,
    ),
    index('idx_bots_group_members_bot_id').on(table.botId),
  ],
);

export const botsMcpConnectors = botsTable(
  'mcp_connectors',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    slug: varchar('slug', { length: 64 }).notNull(),
    transport: varchar('transport', { length: 16 }).notNull(),
    url: varchar('url', { length: 2048 }).notNull(),
    authType: varchar('auth_type', { length: 16 }).notNull().default('headers'),
    oauthStatus: varchar('oauth_status', { length: 24 })
      .notNull()
      .default('none'),
    oauthExpiresAt: timestamp('oauth_expires_at', { fsp: 3 }),
    encryptedOAuthState: text('encrypted_oauth_state'),
    encryptedHeaders: text('encrypted_headers').notNull(),
    headerKeysJson: text('header_keys_json').notNull(),
    approvalMode: varchar('approval_mode', { length: 32 })
      .notNull()
      .default('write_only'),
    enabled: boolean('enabled').notNull().default(true),
    deletedAt: timestamp('deleted_at', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [index('idx_bots_mcp_connectors_user_id').on(table.userId)],
);

export const botsBotConnectors = botsTable(
  'bot_connectors',
  {
    botId: varchar('bot_id', { length: 36 }).notNull(),
    connectorId: varchar('connector_id', { length: 36 }).notNull(),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_bot_connectors_bot_connector').on(
      table.botId,
      table.connectorId,
    ),
    index('idx_bots_bot_connectors_connector_id').on(table.connectorId),
  ],
);

export const botsAttachments = botsTable(
  'attachments',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    scopeType: varchar('scope_type', { length: 16 }),
    scopeId: varchar('scope_id', { length: 36 }),
    messageId: varchar('message_id', { length: 128 }),
    filename: varchar('filename', { length: 255 }).notNull(),
    mimeType: varchar('mime_type', { length: 255 }).notNull(),
    kind: varchar('kind', { length: 16 }).notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number', unsigned: true }).notNull(),
    storageDriver: varchar('storage_driver', { length: 16 }).notNull(),
    storageKey: varchar('storage_key', { length: 512 }).notNull(),
    status: varchar('status', { length: 16 }).notNull().default('pending'),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    boundAt: timestamp('bound_at', { fsp: 3 }),
  },
  (table) => [
    index('idx_bots_attachments_user_id').on(table.userId),
    index('idx_bots_attachments_scope').on(table.scopeType, table.scopeId),
    index('idx_bots_attachments_message_id').on(table.messageId),
    index('idx_bots_attachments_status_created').on(
      table.status,
      table.createdAt,
    ),
  ],
);

export const botsArtifacts = botsTable(
  'artifacts',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    title: varchar('title', { length: 200 }).notNull(),
    kind: varchar('kind', { length: 16 }).notNull(),
    currentVersion: int('current_version').notNull().default(1),
    pinned: boolean('pinned').notNull().default(false),
    summary: text('summary'),
    sourceSessionId: varchar('source_session_id', { length: 36 }),
    creatorBotId: varchar('creator_bot_id', { length: 36 }).notNull(),
    lastAuthorBotId: varchar('last_author_bot_id', { length: 36 }).notNull(),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_bots_artifacts_user_updated').on(table.userId, table.updatedAt),
    index('idx_bots_artifacts_user_pinned').on(
      table.userId,
      table.pinned,
      table.updatedAt,
    ),
  ],
);

export const botsArtifactRevisions = botsTable(
  'artifact_revisions',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    artifactId: varchar('artifact_id', { length: 36 }).notNull(),
    version: int('version').notNull(),
    content: longtext('content').notNull(),
    summary: text('summary'),
    authorBotId: varchar('author_bot_id', { length: 36 }).notNull(),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_artifact_revisions_artifact_version').on(
      table.artifactId,
      table.version,
    ),
    index('idx_bots_artifact_revisions_artifact_id').on(table.artifactId),
  ],
);

export const botsArtifactStates = botsTable(
  'artifact_states',
  {
    artifactId: varchar('artifact_id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    stateJson: longtext('state_json')
      .notNull()
      .default(sql`('{}')`),
    version: int('version').notNull().default(0),
    updatedBy: varchar('updated_by', { length: 36 }),
    updatedAt: timestamp('updated_at', { fsp: 3 }),
  },
  (table) => [index('idx_bots_artifact_states_user_id').on(table.userId)],
);

export const botsArtifactShares = botsTable(
  'artifact_shares',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    artifactId: varchar('artifact_id', { length: 36 }).notNull(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    tokenPrefix: varchar('token_prefix', { length: 32 }).notNull(),
    snapshotVersion: int('snapshot_version').notNull(),
    snapshotContent: longtext('snapshot_content').notNull(),
    snapshotStateJson: longtext('snapshot_state_json').notNull(),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_artifact_shares_artifact_id').on(table.artifactId),
    uniqueIndex('uq_bots_artifact_shares_token_hash').on(table.tokenHash),
    index('idx_bots_artifact_shares_user_id').on(table.userId),
  ],
);

export const botsRoutines = botsTable(
  'routines',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    name: varchar('name', { length: 120 }).notNull(),
    prompt: text('prompt').notNull(),
    targetType: varchar('target_type', { length: 16 }).notNull(),
    targetId: varchar('target_id', { length: 36 }).notNull(),
    mentionBotIdsJson: text('mention_bot_ids_json'),
    modelTier: varchar('model_tier', { length: 16 }),
    triggerKind: varchar('trigger_kind', { length: 16 }).notNull(),
    scheduleKind: varchar('schedule_kind', { length: 16 }),
    cronExpression: varchar('cron_expression', { length: 128 }),
    runAt: timestamp('run_at', { fsp: 3 }),
    timezone: varchar('timezone', { length: 100 }),
    webhookTokenHash: varchar('webhook_token_hash', { length: 64 }),
    webhookTokenPrefix: varchar('webhook_token_prefix', { length: 32 }),
    enabled: boolean('enabled').notNull().default(true),
    nextRunAt: timestamp('next_run_at', { fsp: 3 }),
    lastRunAt: timestamp('last_run_at', { fsp: 3 }),
    lastRunStatus: varchar('last_run_status', { length: 32 }),
    lastError: varchar('last_error', { length: 500 }),
    consecutiveFailures: int('consecutive_failures').notNull().default(0),
    deletedAt: timestamp('deleted_at', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_bots_routines_user_id').on(table.userId),
    index('idx_bots_routines_target').on(table.targetType, table.targetId),
    index('idx_bots_routines_due').on(
      table.enabled,
      table.triggerKind,
      table.nextRunAt,
    ),
  ],
);

export const botsRoutineRuns = botsTable(
  'routine_runs',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    routineId: varchar('routine_id', { length: 36 }).notNull(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    triggerKind: varchar('trigger_kind', { length: 16 }).notNull(),
    countedTowardQuota: boolean('counted_toward_quota').notNull().default(true),
    status: varchar('status', { length: 32 }),
    chatRunId: varchar('chat_run_id', { length: 36 }),
    targetType: varchar('target_type', { length: 16 }),
    targetId: varchar('target_id', { length: 36 }),
    summary: varchar('summary', { length: 500 }),
    errorMessage: varchar('error_message', { length: 500 }),
    triggeredAt: timestamp('triggered_at', { fsp: 3 }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { fsp: 3 }),
    durationMs: int('duration_ms'),
  },
  (table) => [
    index('idx_bots_routine_runs_user_triggered').on(
      table.userId,
      table.triggeredAt,
    ),
    index('idx_bots_routine_runs_routine_id').on(table.routineId),
  ],
);

export const botsPushSubscriptions = botsTable(
  'push_subscriptions',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    endpoint: varchar('endpoint', { length: 2048 }).notNull(),
    endpointHash: varchar('endpoint_hash', { length: 64 }).notNull(),
    p256dh: varchar('p256dh', { length: 512 }).notNull(),
    auth: varchar('auth', { length: 512 }).notNull(),
    deviceLabel: varchar('device_label', { length: 120 }),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_push_subscriptions_endpoint_hash').on(
      table.endpointHash,
    ),
    index('idx_bots_push_subscriptions_user_id').on(table.userId),
  ],
);

export const botsSkills = botsTable(
  'skills',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    slug: varchar('slug', { length: 64 }).notNull(),
    description: varchar('description', { length: 500 }).notNull().default(''),
    content: text('content').notNull(),
    deletedAt: timestamp('deleted_at', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_bots_skills_user_id').on(table.userId),
    index('idx_bots_skills_user_slug').on(table.userId, table.slug),
  ],
);

export const botsBotSkills = botsTable(
  'bot_skills',
  {
    botId: varchar('bot_id', { length: 36 }).notNull(),
    skillId: varchar('skill_id', { length: 36 }).notNull(),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_bot_skills_bot_skill').on(table.botId, table.skillId),
    index('idx_bots_bot_skills_skill_id').on(table.skillId),
  ],
);

export const botsBotListings = botsTable(
  'bot_listings',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    authorUserId: varchar('author_user_id', { length: 36 }).notNull(),
    authorDisplayName: varchar('author_display_name', { length: 100 }).notNull(),
    sourceBotId: varchar('source_bot_id', { length: 36 }),
    name: varchar('name', { length: 100 }).notNull(),
    description: varchar('description', { length: 500 }).notNull().default(''),
    avatar: varchar('avatar', { length: 64 }).notNull(),
    systemPrompt: text('system_prompt').notNull(),
    executionEnabled: boolean('execution_enabled').notNull().default(true),
    webSearchEnabled: boolean('web_search_enabled').notNull().default(true),
    targetPreference: varchar('target_preference', { length: 32 })
      .notNull()
      .default('auto'),
    bundledSkillsJson: longtext('bundled_skills_json').notNull(),
    connectorDeclarationsJson: text('connector_declarations_json').notNull(),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_bots_bot_listings_author_id').on(table.authorUserId),
    index('idx_bots_bot_listings_created_at').on(table.createdAt),
  ],
);

export const botsChannels = botsTable(
  'channels',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    provider: varchar('provider', { length: 32 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    encryptedCredentials: text('encrypted_credentials').notNull(),
    credentialHint: varchar('credential_hint', { length: 64 }).notNull(),
    enabled: boolean('enabled').notNull().default(true),
    status: varchar('status', { length: 24 }).notNull().default('disconnected'),
    lastError: varchar('last_error', { length: 500 }),
    cursor: bigint('cursor', { mode: 'number', unsigned: true }),
    deletedAt: timestamp('deleted_at', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [index('idx_bots_channels_user_id').on(table.userId)],
);

export const botsChannelBindings = botsTable(
  'channel_bindings',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    channelId: varchar('channel_id', { length: 36 }).notNull(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    externalChatId: varchar('external_chat_id', { length: 128 }).notNull(),
    externalChatType: varchar('external_chat_type', { length: 16 }).notNull(),
    externalChatTitle: varchar('external_chat_title', { length: 255 }),
    ownerExternalUserId: varchar('owner_external_user_id', {
      length: 128,
    }).notNull(),
    targetType: varchar('target_type', { length: 16 }).notNull(),
    targetId: varchar('target_id', { length: 36 }).notNull(),
    notifyProactive: boolean('notify_proactive').notNull().default(false),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_channel_bindings_channel_chat').on(
      table.channelId,
      table.externalChatId,
    ),
    index('idx_bots_channel_bindings_user_id').on(table.userId),
    index('idx_bots_channel_bindings_target').on(
      table.targetType,
      table.targetId,
    ),
  ],
);

export const botsChannelPairingCodes = botsTable(
  'channel_pairing_codes',
  {
    codeHash: varchar('code_hash', { length: 64 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    channelId: varchar('channel_id', { length: 36 }).notNull(),
    targetType: varchar('target_type', { length: 16 }).notNull(),
    targetId: varchar('target_id', { length: 36 }).notNull(),
    notifyProactive: boolean('notify_proactive').notNull().default(false),
    expiresAt: timestamp('expires_at', { fsp: 3 }).notNull(),
    consumedAt: timestamp('consumed_at', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_bots_channel_pairing_codes_user_expires').on(
      table.userId,
      table.expiresAt,
    ),
  ],
);

export { botsDigestSettings } from './digest-schema.js';
export { botsBotSecrets, botsExecutionSecrets } from './secrets-schema.js';

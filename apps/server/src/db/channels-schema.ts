import {
  bigint,
  boolean,
  index,
  mysqlTableCreator,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/mysql-core';

const botsTable = mysqlTableCreator((name) => `bots_${name}`);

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
    inboundOnly: boolean('inbound_only').notNull().default(false),
    preferredMachineId: varchar('preferred_machine_id', { length: 64 }),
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
    inboundOnly: boolean('inbound_only').notNull().default(false),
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

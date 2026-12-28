import {
  index,
  mysqlTableCreator,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/mysql-core';

const botsTable = mysqlTableCreator((name) => `bots_${name}`);

export const botsExecutionSecrets = botsTable(
  'execution_secrets',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    name: varchar('name', { length: 64 }).notNull(),
    description: varchar('description', { length: 200 }).notNull().default(''),
    encryptedValue: text('encrypted_value').notNull(),
    targetScope: varchar('target_scope', { length: 32 })
      .notNull()
      .default('both'),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_execution_secrets_user_name').on(
      table.userId,
      table.name,
    ),
    index('idx_bots_execution_secrets_user_id').on(table.userId),
  ],
);

export const botsBotSecrets = botsTable(
  'bot_secrets',
  {
    botId: varchar('bot_id', { length: 36 }).notNull(),
    secretId: varchar('secret_id', { length: 36 }).notNull(),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_bots_bot_secrets_bot_secret').on(
      table.botId,
      table.secretId,
    ),
    index('idx_bots_bot_secrets_secret_id').on(table.secretId),
  ],
);

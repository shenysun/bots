import {
  boolean,
  index,
  int,
  mysqlTableCreator,
  timestamp,
  varchar,
} from 'drizzle-orm/mysql-core';

const botsTable = mysqlTableCreator((name) => `bots_${name}`);

export const botsDigestSettings = botsTable(
  'digest_settings',
  {
    userId: varchar('user_id', { length: 36 }).primaryKey(),
    enabled: boolean('enabled').notNull().default(false),
    deliveryTimeLocal: varchar('delivery_time_local', { length: 5 })
      .notNull()
      .default('08:00'),
    timezone: varchar('timezone', { length: 100 }).notNull().default('UTC'),
    lookbackHours: int('lookback_hours').notNull().default(24),
    skipIfEmpty: boolean('skip_if_empty').notNull().default(true),
    channelBindingId: varchar('channel_binding_id', { length: 36 }),
    nextDeliveryAt: timestamp('next_delivery_at', { fsp: 3 }),
    lastDeliveredAt: timestamp('last_delivered_at', { fsp: 3 }),
    lastError: varchar('last_error', { length: 500 }),
    createdAt: timestamp('created_at', { fsp: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { fsp: 3 }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_bots_digest_settings_due').on(
      table.enabled,
      table.nextDeliveryAt,
    ),
  ],
);

import { eq } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { botsUsers } from '../db/schema.js';

type QueryDb = Pick<MySql2Database, 'select'>;

export interface LockedUserRow {
  readonly id: string;
  readonly displayName: string;
}

/**
 * Acquires an exclusive row lock on `bots_users` inside an open transaction to
 * serialize per-user quota, slug uniqueness, and cross-table portability writes
 * under MySQL REPEATABLE READ.
 */
export async function lockUserRow(
  tx: QueryDb,
  userId: string,
): Promise<LockedUserRow | null> {
  const rows = await tx
    .select({ id: botsUsers.id, displayName: botsUsers.displayName })
    .from(botsUsers)
    .where(eq(botsUsers.id, userId))
    .for('update')
    .limit(1);
  return rows[0] ?? null;
}

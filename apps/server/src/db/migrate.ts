import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/mysql2';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import mysql from 'mysql2/promise';
import { loadServerConfig } from '../config/load-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, '../../drizzle');

async function main(): Promise<void> {
  const { env } = loadServerConfig({ requireMysql: true });
  if (!env.MYSQL_URL) {
    throw new Error('MYSQL_URL is required for database migrations');
  }

  const connection = await mysql.createConnection({
    uri: env.MYSQL_URL,
    multipleStatements: true,
  });

  try {
    const db = drizzle(connection);
    await migrate(db, { migrationsFolder });
    process.stdout.write('Database migrations applied successfully.\n');
  } finally {
    await connection.end();
  }
}

main().catch((err) => {
  process.stderr.write(
    `Database migration failed: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});

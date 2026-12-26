import { buildServer } from './app.js';
import { loadServerConfig } from './config/load-config.js';
import { writeModelTierStartupWarnings } from './orchestrator/model-tiers.js';
import { MySqlBotsRepository } from './repositories/mysql-repository.js';

async function main(): Promise<void> {
  const { env } = loadServerConfig({ requireMysql: true });
  if (!env.MYSQL_URL) {
    throw new Error('MYSQL_URL is required');
  }

  const repository = new MySqlBotsRepository(env.MYSQL_URL);
  const { app, modelTierPreflight } = await buildServer({ env, repository });
  writeModelTierStartupWarnings(modelTierPreflight.startupWarnings);

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await app.listen({ port: env.PORT, host: env.HOST });
}

main().catch((err) => {
  process.stderr.write(
    `Failed to start bots-server: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});

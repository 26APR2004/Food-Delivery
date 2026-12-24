import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { runMigrations } from './db/migrate.js';
import { closePool } from './db/pool.js';
import { closeRedis } from './redis/client.js';
import { closeQueues } from './modules/dispatch/dispatch.queue.js';

async function main() {
  const config = getConfig();

  // Ensure schema exists when running locally
  if (config.NODE_ENV !== 'production') {
    await runMigrations();
  }

  const app = await buildApp();

  const shutdown = async (signal: string) => {
    console.log(`[api] received ${signal}, shutting down...`);
    await app.close().catch(() => undefined);
    await closeQueues().catch(() => undefined);
    await closeRedis().catch(() => undefined);
    await closePool().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.PORT, host: config.HOST });
  console.log(`[api] Tomato Live listening on http://${config.HOST}:${config.PORT} (docs at /docs)`);
}

main().catch((err) => {
  console.error('[api] fatal startup error:', err);
  process.exit(1);
});

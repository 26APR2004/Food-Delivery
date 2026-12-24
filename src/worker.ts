import { runMigrations } from './db/migrate.js';
import { closePool } from './db/pool.js';
import { closeRedis } from './redis/client.js';
import { closeQueues } from './modules/dispatch/dispatch.queue.js';
import { startDispatchWorkers } from './modules/dispatch/dispatch.worker.js';

async function main() {
  await runMigrations();
  const handle = startDispatchWorkers({ enableTimers: true });
  console.log('[worker] Tomato Live dispatch worker started (queues + sweeper + reconciler)');

  const shutdown = async (signal: string) => {
    console.log(`[worker] received ${signal}, shutting down...`);
    await handle.stop().catch(() => undefined);
    await closeQueues().catch(() => undefined);
    await closeRedis().catch(() => undefined);
    await closePool().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[worker] fatal startup error:', err);
  process.exit(1);
});

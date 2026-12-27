import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { runMigrations } from './db/migrate.js';
import { closePool } from './db/pool.js';
import { closeRedis } from './redis/client.js';
import { closeQueues } from './modules/dispatch/dispatch.queue.js';
import { startDispatchWorkers } from './modules/dispatch/dispatch.worker.js';

/**
 * Combined single-process entrypoint (API + BullMQ dispatch worker + timers)
 * for low-memory free-tier hosts such as Render Free Web Service (512 MB RAM).
 * Local Docker Compose and multi-service deployments still run src/server.ts
 * and src/worker.ts separately.
 */
async function main() {
  const config = getConfig();

  await runMigrations();

  const workerHandle = startDispatchWorkers({ enableTimers: true });
  console.log('[all] Tomato Live dispatch worker started (queues + sweeper + reconciler)');

  const app = await buildApp();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[all] received ${signal}, shutting down...`);
    await app.close().catch(() => undefined);
    await workerHandle.stop().catch(() => undefined);
    await closeQueues().catch(() => undefined);
    await closeRedis().catch(() => undefined);
    await closePool().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.PORT, host: config.HOST });
  console.log(`[all] Tomato Live listening on http://${config.HOST}:${config.PORT} (docs at /docs)`);
}

main().catch((err) => {
  console.error('[all] fatal startup error:', err);
  process.exit(1);
});

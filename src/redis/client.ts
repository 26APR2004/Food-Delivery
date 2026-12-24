import { Redis } from 'ioredis';
import { getConfig } from '../config.js';

let redisClient: Redis | null = null;
let redisSubscriber: Redis | null = null;

export const REDIS_KEYS = {
  ridersGeo: 'riders:geo',
  ridersLastSeen: 'riders:last_seen',
  riderMeta: (riderId: string) => `rider:meta:${riderId}`,
  riderActiveOrders: (riderId: string) => `rider:active_orders:${riderId}`,
  orderTrackChannel: (orderId: string) => `order:track:${orderId}`,
};

export function createRedisConnection(label = 'default'): Redis {
  const config = getConfig();
  const client = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false,
  });
  client.on('error', (err) => {
    if (config.NODE_ENV !== 'test') {
      console.error(`[redis:${label}] error:`, err.message);
    }
  });
  return client;
}

export function getRedis(): Redis {
  if (!redisClient) {
    redisClient = createRedisConnection('cmd');
  }
  return redisClient;
}

export function getRedisSubscriber(): Redis {
  if (!redisSubscriber) {
    redisSubscriber = createRedisConnection('sub');
  }
  return redisSubscriber;
}

export async function closeRedis(): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (redisClient) {
    const c = redisClient;
    redisClient = null;
    tasks.push(c.quit().catch(() => c.disconnect()));
  }
  if (redisSubscriber) {
    const s = redisSubscriber;
    redisSubscriber = null;
    tasks.push(s.quit().catch(() => s.disconnect()));
  }
  await Promise.all(tasks);
}

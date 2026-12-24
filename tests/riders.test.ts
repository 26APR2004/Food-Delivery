import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { getPool } from '../src/db/pool.js';
import { getRedis, REDIS_KEYS } from '../src/redis/client.js';
import { findNearbyRiders, sweepOfflineRiders } from '../src/modules/riders/riders.service.js';
import { authHeader, resetState, seedActors, setupTestApp } from './helpers.js';

describe('M3 Rider Locations & Offline Sweeper', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await setupTestApp();
  });

  beforeEach(async () => {
    await resetState();
  });

  afterAll(async () => {
    await app.close();
  });

  it('stores pings in Redis GEO + last_seen ZSET and does not write every ping to Postgres', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 0, customers: 0 });
    const rider = actors.riders[0];

    const initialDb = await getPool().query<{ last_online_at: Date }>(
      `SELECT last_online_at FROM riders WHERE id = $1`,
      [rider.id]
    );
    const initialTimestamp = initialDb.rows[0].last_online_at.getTime();

    // Send 5 rapid pings
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/location`,
        headers: authHeader(rider.token),
        payload: {
          lat: 12.9716 + i * 0.001,
          lng: 77.5946 + i * 0.001,
          heading: 90,
          speed: 24,
        },
      });
      expect(res.statusCode).toBe(200);
    }

    // Verify Postgres was NOT updated on subsequent pings while already ONLINE
    const afterDb = await getPool().query<{ last_online_at: Date }>(
      `SELECT last_online_at FROM riders WHERE id = $1`,
      [rider.id]
    );
    expect(afterDb.rows[0].last_online_at.getTime()).toBe(initialTimestamp);

    // Verify Redis GEO search finds rider sorted by distance
    const nearby = await findNearbyRiders(12.9756, 77.5986, 5);
    expect(nearby.map((n) => n.riderId)).toContain(rider.id);
  });

  it('marks stale riders OFFLINE, removes from GEO set, and brings them back ONLINE on next ping', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 0, customers: 0 });
    const rider = actors.riders[0];
    const redis = getRedis();

    // Backdate last_seen to 120 seconds ago
    const staleMs = Date.now() - 120_000;
    await redis.zadd(REDIS_KEYS.ridersLastSeen, staleMs, rider.id);

    const swept = await sweepOfflineRiders(60);
    expect(swept).toContain(rider.id);

    const dbStatus = await getPool().query<{ status: string }>(
      `SELECT status FROM riders WHERE id = $1`,
      [rider.id]
    );
    expect(dbStatus.rows[0].status).toBe('OFFLINE');

    const nearbyAfterSweep = await findNearbyRiders(12.9716, 77.5946, 5);
    expect(nearbyAfterSweep.map((n) => n.riderId)).not.toContain(rider.id);

    // Rider pings again -> comes back ONLINE and reappears in GEO
    const pingRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: authHeader(rider.token),
      payload: { lat: 12.9716, lng: 77.5946, speed: 18 },
    });
    expect(pingRes.statusCode).toBe(200);

    const dbStatusBack = await getPool().query<{ status: string }>(
      `SELECT status FROM riders WHERE id = $1`,
      [rider.id]
    );
    expect(dbStatusBack.rows[0].status).toBe('ONLINE');

    const nearbyBack = await findNearbyRiders(12.9716, 77.5946, 5);
    expect(nearbyBack.map((n) => n.riderId)).toContain(rider.id);
  });
});

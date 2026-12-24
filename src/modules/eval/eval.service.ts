import crypto from 'node:crypto';
import { withTransaction } from '../../db/pool.js';
import { getRedis, REDIS_KEYS } from '../../redis/client.js';
import { randomPointNear } from '../../common/geo.js';
import { signToken } from '../auth/auth.service.js';

export interface EvalActorsInput {
  riders: number;
  restaurants: number;
  customers: number;
  near: { lat: number; lng: number };
  rider_capacity: number;
}

export interface EvalActorsOutput {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

const EVAL_TOKEN_TTL = '30d';

export async function createEvalActors(input: EvalActorsInput): Promise<EvalActorsOutput> {
  const riderCoords: Array<{ id: string; lat: number; lng: number; capacity: number }> = [];

  const created = await withTransaction(async (client) => {
    const riders: EvalActorsOutput['riders'] = [];
    const restaurants: EvalActorsOutput['restaurants'] = [];
    const customers: EvalActorsOutput['customers'] = [];

    for (let i = 0; i < input.riders; i++) {
      const id = crypto.randomUUID();
      const name = `Eval Rider ${i + 1}`;
      const pt = randomPointNear(input.near.lat, input.near.lng, 500);
      await client.query(
        `INSERT INTO users (id, name, role) VALUES ($1, $2, 'rider')`,
        [id, name]
      );
      await client.query(
        `INSERT INTO riders (id, capacity, status, last_online_at) VALUES ($1, $2, 'ONLINE', NOW())`,
        [id, input.rider_capacity]
      );
      riderCoords.push({ id, lat: pt.lat, lng: pt.lng, capacity: input.rider_capacity });
      riders.push({
        id,
        token: signToken({ id, role: 'rider', name }, EVAL_TOKEN_TTL),
        capacity: input.rider_capacity,
      });
    }

    for (let i = 0; i < input.restaurants; i++) {
      const id = crypto.randomUUID();
      const name = `Eval Restaurant ${i + 1}`;
      const pt = randomPointNear(input.near.lat, input.near.lng, 300);
      await client.query(
        `INSERT INTO users (id, name, role) VALUES ($1, $2, 'restaurant')`,
        [id, name]
      );
      await client.query(
        `INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)`,
        [id, name, pt.lat, pt.lng]
      );
      restaurants.push({
        id,
        token: signToken({ id, role: 'restaurant', name }, EVAL_TOKEN_TTL),
      });
    }

    for (let i = 0; i < input.customers; i++) {
      const id = crypto.randomUUID();
      const name = `Eval Customer ${i + 1}`;
      await client.query(
        `INSERT INTO users (id, name, role) VALUES ($1, $2, 'customer')`,
        [id, name]
      );
      customers.push({
        id,
        token: signToken({ id, role: 'customer', name }, EVAL_TOKEN_TTL),
      });
    }

    return { riders, restaurants, customers };
  });

  if (riderCoords.length > 0) {
    const redis = getRedis();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const pipeline = redis.pipeline();
    for (const r of riderCoords) {
      pipeline.geoadd(REDIS_KEYS.ridersGeo, r.lng, r.lat, r.id);
      pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, r.id);
      pipeline.hset(REDIS_KEYS.riderMeta(r.id), {
        lat: String(r.lat),
        lng: String(r.lng),
        heading: '',
        speed: '',
        status: 'ONLINE',
        updated_at: nowIso,
      });
    }
    await pipeline.exec();
  }

  return created;
}

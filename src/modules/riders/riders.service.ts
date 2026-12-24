import { getPool } from '../../db/pool.js';
import { getRedis, REDIS_KEYS } from '../../redis/client.js';
import { getConfig } from '../../config.js';
import { Errors } from '../../common/errors.js';
import { computeOrderEta, publishTrackingEvent } from '../tracking/tracking.service.js';
import type { AuthUser, OrderRecord, RiderLocationPoint } from '../../common/types.js';
import { toOrderDto } from '../../common/types.js';

export interface UpdateLocationInput {
  lat: number;
  lng: number;
  heading?: number | null;
  speed?: number | null;
}

/**
 * High-throughput rider location ingestion.
 * Hot path hits Redis ONLY (GEOADD + ZADD + HSET + pub/sub for active orders).
 * Postgres is ONLY touched on the rare OFFLINE -> ONLINE transition.
 */
export async function updateRiderLocation(
  user: AuthUser,
  riderId: string,
  input: UpdateLocationInput
): Promise<{ rider_id: string; status: 'ONLINE'; timestamp: string }> {
  if (user.role !== 'admin' && (user.role !== 'rider' || user.id !== riderId)) {
    throw Errors.forbidden('Riders can only update their own location', 'RIDER_FORBIDDEN');
  }

  const redis = getRedis();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const metaKey = REDIS_KEYS.riderMeta(riderId);

  const prevStatus = await redis.hget(metaKey, 'status');

  // Verify rider exists only when transitioning into ONLINE from unknown/OFFLINE state
  if (prevStatus !== 'ONLINE') {
    const pool = getPool();
    const res = await pool.query<{ id: string }>(
      `UPDATE riders
       SET status = 'ONLINE', last_online_at = NOW()
       WHERE id = $1
       RETURNING id`,
      [riderId]
    );
    if (res.rowCount === 0) {
      throw Errors.notFound('Rider not found', 'RIDER_NOT_FOUND');
    }
  }

  const pipeline = redis.pipeline();
  // IMPORTANT: Redis GEOADD expects (longitude, latitude, member)
  pipeline.geoadd(REDIS_KEYS.ridersGeo, input.lng, input.lat, riderId);
  pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, riderId);
  pipeline.hset(metaKey, {
    lat: String(input.lat),
    lng: String(input.lng),
    heading: input.heading !== undefined && input.heading !== null ? String(input.heading) : '',
    speed: input.speed !== undefined && input.speed !== null ? String(input.speed) : '',
    status: 'ONLINE',
    updated_at: nowIso,
  });
  await pipeline.exec();

  // Fan out location + ETA updates to any active orders assigned to this rider (cached in Redis Set)
  const activeOrderIds = await redis.smembers(REDIS_KEYS.riderActiveOrders(riderId));
  if (activeOrderIds.length > 0) {
    const locationPoint: RiderLocationPoint = {
      lat: input.lat,
      lng: input.lng,
      heading: input.heading ?? null,
      speed: input.speed ?? null,
      status: 'ONLINE',
      timestamp: nowIso,
    };

    const pool = getPool();
    const ordersRes = await pool.query<OrderRecord>(
      `SELECT * FROM orders WHERE id = ANY($1::uuid[]) AND rider_id = $2 AND status IN ('READY', 'PICKED_UP')`,
      [activeOrderIds, riderId]
    );
    const activeSet = new Set(ordersRes.rows.map((r) => r.id));

    // Self-heal stale entries in Redis active order cache
    const staleIds = activeOrderIds.filter((id) => !activeSet.has(id));
    if (staleIds.length > 0) {
      await redis.srem(REDIS_KEYS.riderActiveOrders(riderId), ...staleIds).catch(() => undefined);
    }

    await Promise.all(
      ordersRes.rows.map(async (row) => {
        const dto = toOrderDto(row);
        await publishTrackingEvent(dto.id, {
          type: 'rider_location',
          data: {
            order_id: dto.id,
            rider_id: riderId,
            lat: locationPoint.lat,
            lng: locationPoint.lng,
            heading: locationPoint.heading,
            speed: locationPoint.speed,
            timestamp: nowIso,
          },
        });
        const eta = computeOrderEta(dto, locationPoint);
        if (eta) {
          await publishTrackingEvent(dto.id, {
            type: 'eta_update',
            data: {
              order_id: dto.id,
              ...eta,
            },
          });
        }
      })
    );
  }

  return { rider_id: riderId, status: 'ONLINE', timestamp: nowIso };
}

/**
 * Mark riders whose last_seen score is older than RIDER_OFFLINE_SECONDS as OFFLINE
 * and remove them from the Redis GEO set.
 */
export async function sweepOfflineRiders(offlineSecondsOverride?: number): Promise<string[]> {
  const config = getConfig();
  const thresholdSeconds = offlineSecondsOverride ?? config.RIDER_OFFLINE_SECONDS;
  const cutoffMs = Date.now() - thresholdSeconds * 1000;
  const redis = getRedis();

  const staleIds = await redis.zrangebyscore(REDIS_KEYS.ridersLastSeen, '-inf', cutoffMs);
  if (staleIds.length === 0) return [];

  const pipeline = redis.pipeline();
  for (const id of staleIds) {
    pipeline.zrem(REDIS_KEYS.ridersGeo, id);
    pipeline.zrem(REDIS_KEYS.ridersLastSeen, id);
    pipeline.hset(REDIS_KEYS.riderMeta(id), 'status', 'OFFLINE');
  }
  await pipeline.exec();

  const pool = getPool();
  await pool.query(
    `UPDATE riders SET status = 'OFFLINE' WHERE id = ANY($1::uuid[]) AND status <> 'OFFLINE'`,
    [staleIds]
  );

  return staleIds;
}

export interface NearbyRiderCandidate {
  riderId: string;
  distanceKm: number;
  distanceMeters: number;
}

/**
 * Query nearest online riders from Redis GEO within radiusKm, sorted by distance ascending.
 */
export async function findNearbyRiders(
  lat: number,
  lng: number,
  radiusKm: number,
  excludeIds: Set<string> = new Set(),
  limit = 50
): Promise<NearbyRiderCandidate[]> {
  const redis = getRedis();
  const raw = (await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
    'COUNT',
    limit
  )) as Array<[string, string]>;

  const results: NearbyRiderCandidate[] = [];
  for (const entry of raw) {
    const riderId = entry[0];
    const distKm = Number(entry[1]);
    if (excludeIds.has(riderId)) continue;
    results.push({
      riderId,
      distanceKm: distKm,
      distanceMeters: Math.round(distKm * 1000),
    });
  }
  return results;
}

export async function getRiderPendingOffers(user: AuthUser, riderId: string) {
  if (user.role !== 'admin' && (user.role !== 'rider' || user.id !== riderId)) {
    throw Errors.forbidden('Riders can only view their own offers', 'OFFERS_FORBIDDEN');
  }

  const pool = getPool();
  const res = await pool.query<{
    id: string;
    order_id: string;
    status: string;
    expires_at: Date;
    distance_m: number | null;
  }>(
    `SELECT id, order_id, status, expires_at, distance_m
     FROM offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     ORDER BY created_at DESC`,
    [riderId]
  );

  return {
    offers: res.rows.map((r) => ({
      offer_id: r.id,
      order_id: r.order_id,
      status: r.status,
      expires_at: r.expires_at.toISOString(),
      distance_m: r.distance_m !== null ? Math.round(r.distance_m) : null,
    })),
  };
}

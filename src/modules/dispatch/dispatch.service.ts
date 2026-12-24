import crypto from 'node:crypto';
import { getPool, withTransaction } from '../../db/pool.js';
import { getRedis, REDIS_KEYS } from '../../redis/client.js';
import { getConfig } from '../../config.js';
import { Errors } from '../../common/errors.js';
import { haversineMeters } from '../../common/geo.js';
import { toOrderDto, type AuthUser, type OrderRecord } from '../../common/types.js';
import { findNearbyRiders } from '../riders/riders.service.js';
import { enqueueDispatchJob, removeOfferExpiryJob, scheduleOfferExpiryJob } from './dispatch.queue.js';
import { publishOrderStatusChange } from '../tracking/tracking.service.js';

export type DispatchOutcome =
  | { status: 'OFFER_CREATED'; offerId: string; orderId: string; riderId: string; distanceM: number; expiresAt: string; batched: boolean }
  | { status: 'LOCKED_SKIP'; orderId: string }
  | { status: 'NOT_ELIGIBLE'; orderId: string; reason: string }
  | { status: 'OFFER_EXISTS'; orderId: string }
  | { status: 'NO_RIDER_AVAILABLE'; orderId: string; attempt: number; nextRetryMs: number };

interface PgError {
  code?: string;
}

/**
 * Compute dynamic initial search radius: widens when many READY orders are waiting (surge-aware).
 */
async function computeSearchRadii(baseRadiusKm: number, maxRadiusKm: number): Promise<number[]> {
  const config = getConfig();
  const pool = getPool();
  const waitingRes = await pool.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM orders WHERE status = 'READY' AND rider_id IS NULL`
  );
  const waitingCount = waitingRes.rows[0]?.cnt ?? 0;

  let startRadius = baseRadiusKm;
  if (waitingCount >= config.SURGE_WAITING_ORDERS_THRESHOLD * 2) {
    startRadius = Math.min(maxRadiusKm, baseRadiusKm * 3);
  } else if (waitingCount >= config.SURGE_WAITING_ORDERS_THRESHOLD) {
    startRadius = Math.min(maxRadiusKm, baseRadiusKm * 2);
  }

  const radii: number[] = [];
  let r = startRadius;
  while (r < maxRadiusKm) {
    radii.push(Number(r.toFixed(1)));
    r *= 2;
  }
  radii.push(maxRadiusKm);
  return radii;
}

/**
 * Atomic single-rider offer reservation.
 * Strict lock ordering: orders (1) -> riders (1) -> offers (0/1 insert).
 * Never holds locks on multiple riders simultaneously, so deadlocks cannot occur.
 */
async function tryReserveCandidate(
  orderId: string,
  riderId: string,
  distanceM: number,
  ttlSeconds: number
): Promise<
  | { status: 'OFFER_CREATED'; offerId: string; expiresAt: string }
  | { status: 'LOCKED_SKIP' }
  | { status: 'NOT_ELIGIBLE'; reason: string }
  | { status: 'OFFER_EXISTS' }
  | { status: 'RIDER_UNAVAILABLE' }
> {
  try {
    return await withTransaction(async (client) => {
      // 1. Lock order row (skip if another dispatch worker is actively processing it)
      const orderRes = await client.query<{
        id: string;
        status: string;
        rider_id: string | null;
      }>(
        `SELECT id, status, rider_id FROM orders WHERE id = $1 FOR UPDATE SKIP LOCKED`,
        [orderId]
      );
      if (orderRes.rowCount === 0) {
        // Either order doesn't exist or another worker holds its lock right now
        const existsRes = await client.query('SELECT 1 FROM orders WHERE id = $1', [orderId]);
        return existsRes.rowCount === 0
          ? { status: 'NOT_ELIGIBLE' as const, reason: 'order_not_found' }
          : { status: 'LOCKED_SKIP' as const };
      }

      const order = orderRes.rows[0];
      if (order.status !== 'READY' || order.rider_id !== null) {
        return {
          status: 'NOT_ELIGIBLE' as const,
          reason: `order_status=${order.status},rider_id=${order.rider_id ?? 'null'}`,
        };
      }

      // 2. Ensure no live offer already exists for this order
      const liveOfferRes = await client.query(
        `SELECT 1 FROM offers WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED') LIMIT 1`,
        [orderId]
      );
      if (liveOfferRes.rowCount && liveOfferRes.rowCount > 0) {
        return { status: 'OFFER_EXISTS' as const };
      }

      // 3. Lock the single candidate rider row so capacity checks are strictly serialized
      const riderRes = await client.query<{ id: string; capacity: number; status: string }>(
        `SELECT id, capacity, status FROM riders WHERE id = $1 FOR UPDATE`,
        [riderId]
      );
      if (riderRes.rowCount === 0) {
        return { status: 'RIDER_UNAVAILABLE' as const };
      }
      const rider = riderRes.rows[0];
      if (rider.status !== 'ONLINE') {
        return { status: 'RIDER_UNAVAILABLE' as const };
      }

      // 4. Verify rider capacity: (active assigned orders + unexpired pending offers) < capacity
      const loadRes = await client.query<{ active_orders: number; pending_offers: number }>(
        `SELECT
           (SELECT COUNT(*)::int FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')) AS active_orders,
           (SELECT COUNT(*)::int FROM offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()) AS pending_offers`,
        [riderId]
      );
      const activeOrders = loadRes.rows[0]?.active_orders ?? 0;
      const pendingOffers = loadRes.rows[0]?.pending_offers ?? 0;
      if (activeOrders + pendingOffers >= rider.capacity) {
        return { status: 'RIDER_UNAVAILABLE' as const };
      }

      // 5. Create the offer (unique partial index uq_offers_one_live_per_order enforces 1 live offer/order)
      const offerId = crypto.randomUUID();
      const insertRes = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO offers (id, order_id, rider_id, status, distance_m, expires_at)
         VALUES ($1, $2, $3, 'PENDING', $4, NOW() + make_interval(secs => $5))
         RETURNING id, expires_at`,
        [offerId, orderId, riderId, distanceM, ttlSeconds]
      );

      return {
        status: 'OFFER_CREATED' as const,
        offerId: insertRes.rows[0].id,
        expiresAt: insertRes.rows[0].expires_at.toISOString(),
      };
    });
  } catch (err) {
    const pgErr = err as PgError;
    // 23505 = unique_violation on uq_offers_one_live_per_order
    if (pgErr?.code === '23505') {
      return { status: 'OFFER_EXISTS' };
    }
    throw err;
  }
}

/**
 * Main dispatch algorithm invoked by BullMQ worker (never inside HTTP request).
 * Supports radius expansion, surge widening, batching bonus, and idempotent retry.
 */
export async function dispatchOrder(
  orderId: string,
  options: { attempt?: number; scheduleExpiry?: boolean; scheduleRetry?: boolean; offerTtlSeconds?: number } = {}
): Promise<DispatchOutcome> {
  const config = getConfig();
  const attempt = options.attempt ?? 0;
  const shouldScheduleExpiry = options.scheduleExpiry ?? true;
  const shouldScheduleRetry = options.scheduleRetry ?? true;
  const offerTtlSeconds = options.offerTtlSeconds ?? config.OFFER_TTL_SECONDS;

  const pool = getPool();

  // Fast pre-check (non-locking)
  const orderRes = await pool.query<{
    id: string;
    status: string;
    rider_id: string | null;
    pickup_lat: number;
    pickup_lng: number;
  }>(
    `SELECT id, status, rider_id, pickup_lat, pickup_lng FROM orders WHERE id = $1`,
    [orderId]
  );
  if (orderRes.rowCount === 0) {
    return { status: 'NOT_ELIGIBLE', orderId, reason: 'order_not_found' };
  }
  const order = orderRes.rows[0];
  if (order.status !== 'READY' || order.rider_id !== null) {
    return { status: 'NOT_ELIGIBLE', orderId, reason: `status=${order.status}` };
  }

  const liveRes = await pool.query(
    `SELECT 1 FROM offers WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED') LIMIT 1`,
    [orderId]
  );
  if (liveRes.rowCount && liveRes.rowCount > 0) {
    return { status: 'OFFER_EXISTS', orderId };
  }

  // Exclude riders who already declined or expired for this order
  const excludedRes = await pool.query<{ rider_id: string }>(
    `SELECT DISTINCT rider_id FROM offers WHERE order_id = $1 AND status IN ('DECLINED', 'EXPIRED')`,
    [orderId]
  );
  const excludedIds = new Set(excludedRes.rows.map((r) => r.rider_id));

  // Search Redis GEO with progressive radius expansion + surge widening
  const radii = await computeSearchRadii(
    config.DISPATCH_BASE_RADIUS_KM,
    config.DISPATCH_MAX_RADIUS_KM
  );

  for (const radiusKm of radii) {
    const candidates = await findNearbyRiders(
      Number(order.pickup_lat),
      Number(order.pickup_lng),
      radiusKm,
      excludedIds,
      60
    );
    if (candidates.length === 0) continue;

    // Bonus: Check active pickup proximity for route batching (2 orders on one route)
    const candidateIds = candidates.map((c) => c.riderId);
    const activePickupsRes = await pool.query<{
      rider_id: string;
      pickup_lat: number;
      pickup_lng: number;
    }>(
      `SELECT rider_id, pickup_lat, pickup_lng
       FROM orders
       WHERE rider_id = ANY($1::uuid[]) AND status IN ('READY', 'PICKED_UP')`,
      [candidateIds]
    );

    const batchedRiders = new Set<string>();
    for (const row of activePickupsRes.rows) {
      const pickupDistM = haversineMeters(
        Number(order.pickup_lat),
        Number(order.pickup_lng),
        Number(row.pickup_lat),
        Number(row.pickup_lng)
      );
      if (pickupDistM <= config.BATCH_PICKUP_RADIUS_METERS) {
        batchedRiders.add(row.rider_id);
      }
    }

    // Score candidates: effective distance halved for nearby batchable pickup
    const scored = candidates
      .map((c) => ({
        ...c,
        batched: batchedRiders.has(c.riderId),
        score: batchedRiders.has(c.riderId) ? c.distanceMeters * 0.5 : c.distanceMeters,
      }))
      .sort((a, b) => a.score - b.score);

    for (const candidate of scored) {
      const attemptRes = await tryReserveCandidate(
        orderId,
        candidate.riderId,
        candidate.distanceMeters,
        offerTtlSeconds
      );

      if (attemptRes.status === 'OFFER_CREATED') {
        if (shouldScheduleExpiry) {
          await scheduleOfferExpiryJob(
            attemptRes.offerId,
            orderId,
            Math.round(offerTtlSeconds * 1000)
          );
        }
        return {
          status: 'OFFER_CREATED',
          offerId: attemptRes.offerId,
          orderId,
          riderId: candidate.riderId,
          distanceM: candidate.distanceMeters,
          expiresAt: attemptRes.expiresAt,
          batched: candidate.batched,
        };
      }

      if (attemptRes.status === 'LOCKED_SKIP') {
        return { status: 'LOCKED_SKIP', orderId };
      }
      if (attemptRes.status === 'OFFER_EXISTS') {
        return { status: 'OFFER_EXISTS', orderId };
      }
      if (attemptRes.status === 'NOT_ELIGIBLE') {
        return { status: 'NOT_ELIGIBLE', orderId, reason: attemptRes.reason };
      }
      // Otherwise RIDER_UNAVAILABLE — try next candidate
    }
  }

  // No rider available right now — retry with capped exponential backoff until cancelled
  const nextRetryMs = Math.min(30000, 2000 * Math.pow(2, Math.min(attempt, 4)));
  if (shouldScheduleRetry) {
    await enqueueDispatchJob(orderId, {
      attempt: attempt + 1,
      delayMs: nextRetryMs,
      reason: 'no_rider_retry',
    });
  }
  return {
    status: 'NO_RIDER_AVAILABLE',
    orderId,
    attempt,
    nextRetryMs,
  };
}

/**
 * Atomic offer acceptance.
 * Lock order: orders -> riders -> offers (matches dispatch order; deadlock-free).
 * Late accepts or accepts after order moved on return 409 OFFER_EXPIRED without mutating DB.
 */
export async function acceptOffer(user: AuthUser, riderId: string, offerId: string) {
  if (user.role !== 'admin' && (user.role !== 'rider' || user.id !== riderId)) {
    throw Errors.forbidden('Riders can only accept their own offers', 'OFFER_FORBIDDEN');
  }

  const pool = getPool();
  const lookupRes = await pool.query<{ order_id: string; rider_id: string }>(
    `SELECT order_id, rider_id FROM offers WHERE id = $1`,
    [offerId]
  );
  if (lookupRes.rowCount === 0) {
    throw Errors.notFound('Offer not found', 'OFFER_NOT_FOUND');
  }
  const initialOffer = lookupRes.rows[0];
  if (initialOffer.rider_id !== riderId) {
    throw Errors.forbidden('This offer does not belong to the specified rider', 'OFFER_FORBIDDEN');
  }

  const result = await withTransaction(async (client) => {
    // 1. Lock order
    const orderRes = await client.query<OrderRecord>(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [initialOffer.order_id]
    );
    if (orderRes.rowCount === 0) {
      throw Errors.conflict('OFFER_EXPIRED', 'Order no longer exists');
    }
    const order = orderRes.rows[0];

    // 2. Lock rider
    const riderRes = await client.query<{ id: string; capacity: number }>(
      `SELECT id, capacity FROM riders WHERE id = $1 FOR UPDATE`,
      [riderId]
    );
    if (riderRes.rowCount === 0) {
      throw Errors.notFound('Rider not found', 'RIDER_NOT_FOUND');
    }
    const rider = riderRes.rows[0];

    // 3. Lock offer
    const offerRes = await client.query<{
      id: string;
      order_id: string;
      rider_id: string;
      status: string;
      expires_at: Date;
      is_expired: boolean;
    }>(
      `SELECT id, order_id, rider_id, status, expires_at, (expires_at <= NOW()) AS is_expired
       FROM offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId]
    );
    if (offerRes.rowCount === 0) {
      throw Errors.notFound('Offer not found', 'OFFER_NOT_FOUND');
    }
    const offer = offerRes.rows[0];

    if (offer.rider_id !== riderId) {
      throw Errors.forbidden('This offer does not belong to the specified rider', 'OFFER_FORBIDDEN');
    }

    // Strict check: must be PENDING, not expired, and order still READY & unassigned.
    // Do NOT mutate anything on failure.
    if (
      offer.status !== 'PENDING' ||
      offer.is_expired ||
      order.status !== 'READY' ||
      order.rider_id !== null
    ) {
      throw Errors.conflict(
        'OFFER_EXPIRED',
        'Offer has expired or order is no longer available for assignment',
        {
          offer_status: offer.status,
          expired: offer.is_expired,
          order_status: order.status,
          order_assigned: order.rider_id !== null,
        }
      );
    }

    // Double-check capacity invariant (excluding this offer since it's converting into the order)
    const loadRes = await client.query<{ active_orders: number; other_pending: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')) AS active_orders,
         (SELECT COUNT(*)::int FROM offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW() AND id <> $2) AS other_pending`,
      [riderId, offerId]
    );
    const activeOrders = loadRes.rows[0]?.active_orders ?? 0;
    const otherPending = loadRes.rows[0]?.other_pending ?? 0;
    if (activeOrders + otherPending >= rider.capacity) {
      throw Errors.conflict('CAPACITY_EXCEEDED', 'Rider has no remaining capacity');
    }

    // Atomically accept offer & assign rider to order
    await client.query(
      `UPDATE offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );

    const updatedOrderRes = await client.query<OrderRecord>(
      `UPDATE orders SET rider_id = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [order.id, riderId]
    );

    await client.query(
      `INSERT INTO order_events (order_id, actor_id, actor_role, from_status, to_status, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        order.id,
        user.id,
        user.role,
        order.status,
        order.status,
        JSON.stringify({ event: 'RIDER_ASSIGNED', rider_id: riderId, offer_id: offerId }),
      ]
    );

    return toOrderDto(updatedOrderRes.rows[0]);
  });

  // Post-commit: cache active order on rider for hot-path location pub/sub fanout
  const redis = getRedis();
  await redis.sadd(REDIS_KEYS.riderActiveOrders(riderId), result.id).catch(() => undefined);
  await removeOfferExpiryJob(offerId);
  await publishOrderStatusChange(result, result.status, { event: 'RIDER_ASSIGNED', offer_id: offerId }).catch(
    () => undefined
  );

  return {
    offer_id: offerId,
    status: 'ACCEPTED',
    order: result,
  };
}

/**
 * Decline a pending offer and immediately re-enqueue dispatch for the next rider.
 */
export async function declineOffer(user: AuthUser, riderId: string, offerId: string) {
  if (user.role !== 'admin' && (user.role !== 'rider' || user.id !== riderId)) {
    throw Errors.forbidden('Riders can only decline their own offers', 'OFFER_FORBIDDEN');
  }

  const orderId = await withTransaction(async (client) => {
    const res = await client.query<{ id: string; order_id: string; rider_id: string; status: string }>(
      `SELECT id, order_id, rider_id, status FROM offers WHERE id = $1 FOR UPDATE`,
      [offerId]
    );
    if (res.rowCount === 0) {
      throw Errors.notFound('Offer not found', 'OFFER_NOT_FOUND');
    }
    const offer = res.rows[0];
    if (offer.rider_id !== riderId) {
      throw Errors.forbidden('This offer does not belong to the specified rider', 'OFFER_FORBIDDEN');
    }
    if (offer.status !== 'PENDING') {
      throw Errors.conflict('OFFER_EXPIRED', 'Offer is no longer pending');
    }
    await client.query(
      `UPDATE offers SET status = 'DECLINED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );
    return offer.order_id;
  });

  await removeOfferExpiryJob(offerId);
  await enqueueDispatchJob(orderId, { attempt: 0, reason: 'offer_declined' });
  return { offer_id: offerId, order_id: orderId, status: 'DECLINED' };
}

/**
 * Expire a single pending offer (invoked by delayed BullMQ job or reconciler).
 * Releases rider slot and re-enqueues dispatch for the next rider.
 */
export async function expireOffer(
  offerId: string,
  options: { enqueueNext?: boolean } = {}
): Promise<{ expired: boolean; orderId?: string }> {
  const enqueueNext = options.enqueueNext ?? true;

  const outcome = await withTransaction(async (client) => {
    const res = await client.query<{
      id: string;
      order_id: string;
      status: string;
      is_expired: boolean;
    }>(
      `SELECT id, order_id, status, (expires_at <= NOW()) AS is_expired
       FROM offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId]
    );
    if (res.rowCount === 0) return { expired: false as const };
    const offer = res.rows[0];
    if (offer.status !== 'PENDING') return { expired: false as const };
    if (!offer.is_expired) return { expired: false as const };

    await client.query(
      `UPDATE offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );
    return { expired: true as const, orderId: offer.order_id };
  });

  if (outcome.expired && outcome.orderId && enqueueNext) {
    await enqueueDispatchJob(outcome.orderId, {
      attempt: 0,
      reason: 'offer_expired',
    });
  }

  return outcome;
}

/**
 * Periodic reconciler for crash resilience (no lost orders if a worker dies mid-dispatch):
 * 1. Expires any overdue PENDING offers whose delayed job may have been missed.
 * 2. Re-enqueues any READY unassigned order that has no live offer.
 */
export async function reconcileStuckOrders(
  options: { enqueueJobs?: boolean } = {}
): Promise<{ expiredOffers: number; redispatchedOrders: number }> {
  const enqueueJobs = options.enqueueJobs ?? true;
  const pool = getPool();

  // 1. Sweep overdue pending offers
  const overdueRes = await pool.query<{ id: string }>(
    `SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= NOW() LIMIT 200`
  );
  let expiredOffers = 0;
  for (const row of overdueRes.rows) {
    const res = await expireOffer(row.id, { enqueueNext: enqueueJobs });
    if (res.expired) expiredOffers++;
  }

  // 2. Find READY unassigned orders with no live offer
  const stuckRes = await pool.query<{ id: string }>(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM offers f
         WHERE f.order_id = o.id AND f.status IN ('PENDING', 'ACCEPTED')
       )
     ORDER BY o.updated_at ASC
     LIMIT 200`
  );

  let redispatchedOrders = 0;
  if (enqueueJobs) {
    for (const row of stuckRes.rows) {
      await enqueueDispatchJob(row.id, {
        attempt: 0,
        reason: 'reconciler',
        jobId: `reconcile-${row.id}-${Math.floor(Date.now() / 5000)}`,
      });
      redispatchedOrders++;
    }
  } else {
    redispatchedOrders = stuckRes.rowCount ?? 0;
  }

  return { expiredOffers, redispatchedOrders };
}

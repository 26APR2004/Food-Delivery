import crypto from 'node:crypto';
import { getPool, withTransaction } from '../../db/pool.js';
import { getRedis, REDIS_KEYS } from '../../redis/client.js';
import { Errors } from '../../common/errors.js';
import { randomPointNear } from '../../common/geo.js';
import {
  toOrderDto,
  type AuthUser,
  type OrderDto,
  type OrderItem,
  type OrderRecord,
  type OrderStatus,
} from '../../common/types.js';
import { assertValidTransition } from './orders.state.js';
import { enqueueDispatchJob } from '../dispatch/dispatch.queue.js';
import { publishOrderStatusChange } from '../tracking/tracking.service.js';

export interface CreateOrderInput {
  restaurant_id: string;
  items?: OrderItem[];
  total?: number;
  pickup_lat?: number;
  pickup_lng?: number;
  dropoff_lat?: number;
  dropoff_lng?: number;
  notes?: string;
}

export async function createOrder(
  user: AuthUser,
  idempotencyKey: string,
  input: CreateOrderInput
): Promise<{ order: OrderDto; created: boolean }> {
  if (!['customer', 'admin'].includes(user.role)) {
    throw Errors.forbidden('Only customers or admins can place orders', 'INSUFFICIENT_ROLE');
  }

  const trimmedKey = idempotencyKey.trim();
  if (!trimmedKey) {
    throw Errors.badRequest('MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
  }

  const items: OrderItem[] = input.items ?? [];
  let computedTotal = input.total;
  if (computedTotal === undefined) {
    if (items.length === 0) {
      throw Errors.unprocessable('INVALID_ORDER_TOTAL', 'Provide either a positive total or items');
    }
    computedTotal = items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
  }
  computedTotal = Number(computedTotal.toFixed(2));
  if (!Number.isFinite(computedTotal) || computedTotal < 0) {
    throw Errors.unprocessable('INVALID_ORDER_TOTAL', 'Order total must be a non-negative number');
  }

  const result = await withTransaction(async (client) => {
    const restRes = await client.query<{ id: string; lat: number; lng: number }>(
      'SELECT id, lat, lng FROM restaurants WHERE id = $1',
      [input.restaurant_id]
    );
    if (restRes.rowCount === 0) {
      throw Errors.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    }
    const restaurant = restRes.rows[0];
    const pickupLat = input.pickup_lat ?? Number(restaurant.lat);
    const pickupLng = input.pickup_lng ?? Number(restaurant.lng);
    const fallbackDropoff = randomPointNear(pickupLat, pickupLng, 1200);
    const dropoffLat = input.dropoff_lat ?? fallbackDropoff.lat;
    const dropoffLng = input.dropoff_lng ?? fallbackDropoff.lng;

    const orderId = crypto.randomUUID();
    // Atomic idempotency: UNIQUE(customer_id, idempotency_key) + ON CONFLICT DO NOTHING
    const insertRes = await client.query<OrderRecord>(
      `INSERT INTO orders (
        id, customer_id, restaurant_id, status, payment_status, total,
        items, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
        idempotency_key, notes
      )
      VALUES ($1, $2, $3, 'PLACED', 'PENDING', $4, $5::jsonb, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (customer_id, idempotency_key) DO NOTHING
      RETURNING *`,
      [
        orderId,
        user.id,
        input.restaurant_id,
        computedTotal,
        JSON.stringify(items),
        pickupLat,
        pickupLng,
        dropoffLat,
        dropoffLng,
        trimmedKey,
        input.notes ?? null,
      ]
    );

    if (insertRes.rowCount && insertRes.rowCount > 0) {
      const created = insertRes.rows[0];
      await client.query(
        `INSERT INTO order_events (order_id, actor_id, actor_role, from_status, to_status, metadata)
         VALUES ($1, $2, $3, NULL, 'PLACED', $4::jsonb)`,
        [
          created.id,
          user.id,
          user.role,
          JSON.stringify({ idempotency_key: trimmedKey, total: Number(created.total) }),
        ]
      );
      return { order: toOrderDto(created), created: true };
    }

    // Parallel or repeated request hit the unique constraint — return the original order.
    const existingRes = await client.query<OrderRecord>(
      `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
      [user.id, trimmedKey]
    );
    if (existingRes.rowCount === 0) {
      throw Errors.conflict('IDEMPOTENCY_CONFLICT', 'Failed to retrieve idempotent order');
    }
    return { order: toOrderDto(existingRes.rows[0]), created: false };
  });

  if (result.created) {
    publishOrderStatusChange(result.order, null).catch(() => undefined);
  }

  return result;
}

export function assertCanViewOrder(user: AuthUser, order: OrderRecord | OrderDto): void {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && order.customer_id === user.id) return;
  if (user.role === 'restaurant' && order.restaurant_id === user.id) return;
  if (user.role === 'rider' && order.rider_id === user.id) return;
  throw Errors.forbidden('You do not have access to this order', 'ORDER_FORBIDDEN');
}

export async function getOrderById(user: AuthUser, orderId: string): Promise<OrderDto> {
  const pool = getPool();
  const res = await pool.query<OrderRecord>('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (res.rowCount === 0) {
    throw Errors.notFound('Order not found', 'ORDER_NOT_FOUND');
  }
  const row = res.rows[0];
  assertCanViewOrder(user, row);
  return toOrderDto(row);
}

/**
 * List orders visible to the authenticated user (strictly scoped by role & ownership).
 */
export async function listOrdersForUser(user: AuthUser, limit = 100): Promise<OrderDto[]> {
  const pool = getPool();
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  let res;
  if (user.role === 'admin') {
    res = await pool.query<OrderRecord>(
      'SELECT * FROM orders ORDER BY created_at DESC LIMIT $1',
      [safeLimit]
    );
  } else if (user.role === 'customer') {
    res = await pool.query<OrderRecord>(
      'SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT $2',
      [user.id, safeLimit]
    );
  } else if (user.role === 'restaurant') {
    res = await pool.query<OrderRecord>(
      'SELECT * FROM orders WHERE restaurant_id = $1 ORDER BY created_at DESC LIMIT $2',
      [user.id, safeLimit]
    );
  } else {
    res = await pool.query<OrderRecord>(
      'SELECT * FROM orders WHERE rider_id = $1 ORDER BY updated_at DESC LIMIT $2',
      [user.id, safeLimit]
    );
  }
  return res.rows.map(toOrderDto);
}

export async function getOrderEvents(orderId: string) {
  const pool = getPool();
  const res = await pool.query<{
    id: string;
    order_id: string;
    actor_id: string | null;
    actor_role: string;
    from_status: string | null;
    to_status: string;
    metadata: Record<string, unknown>;
    created_at: Date;
  }>(
    `SELECT id, order_id, actor_id, actor_role, from_status, to_status, metadata, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC, id ASC`,
    [orderId]
  );
  return res.rows.map((e) => ({
    id: Number(e.id),
    order_id: e.order_id,
    actor_id: e.actor_id,
    actor_role: e.actor_role,
    from_status: e.from_status,
    to_status: e.to_status,
    metadata: e.metadata ?? {},
    created_at: e.created_at.toISOString(),
  }));
}

export async function transitionOrderStatus(
  user: AuthUser,
  orderId: string,
  nextStatus: OrderStatus,
  reason?: string
): Promise<OrderDto> {
  const txResult = await withTransaction(async (client) => {
    const orderRes = await client.query<OrderRecord>(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (orderRes.rowCount === 0) {
      throw Errors.notFound('Order not found', 'ORDER_NOT_FOUND');
    }
    const order = orderRes.rows[0];

    // Ownership checks per role
    if (user.role === 'restaurant' && order.restaurant_id !== user.id) {
      throw Errors.forbidden('Restaurant does not own this order', 'ORDER_FORBIDDEN');
    }
    if (user.role === 'customer' && order.customer_id !== user.id) {
      throw Errors.forbidden('Customer does not own this order', 'ORDER_FORBIDDEN');
    }
    if (user.role === 'rider' && order.rider_id !== user.id) {
      throw Errors.forbidden('Rider is not assigned to this order', 'ORDER_FORBIDDEN');
    }

    assertValidTransition(order.status, nextStatus, user.role, order.payment_status);

    const prevStatus = order.status;
    const prevRiderId = order.rider_id;

    // On cancellation: release any live PENDING offers and clear rider assignment
    // (freeing capacity immediately). Keep prevRiderId so we can remove from Redis active set.
    let updatedRiderId = order.rider_id;
    if (nextStatus === 'CANCELLED') {
      await client.query(
        `UPDATE offers
         SET status = 'CANCELLED', responded_at = NOW()
         WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')`,
        [orderId]
      );
      updatedRiderId = null;
    }

    const updateRes = await client.query<OrderRecord>(
      `UPDATE orders
       SET status = $2, rider_id = $3, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [orderId, nextStatus, updatedRiderId]
    );

    const updatedOrder = updateRes.rows[0];

    await client.query(
      `INSERT INTO order_events (order_id, actor_id, actor_role, from_status, to_status, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        orderId,
        user.id,
        user.role,
        prevStatus,
        nextStatus,
        JSON.stringify({
          ...(reason ? { reason } : {}),
          ...(prevRiderId && nextStatus === 'CANCELLED' ? { released_rider_id: prevRiderId } : {}),
        }),
      ]
    );

    return {
      order: toOrderDto(updatedOrder),
      prevStatus,
      prevRiderId,
    };
  });

  // Post-commit side effects
  const { order, prevStatus, prevRiderId } = txResult;

  if (prevRiderId && (order.status === 'DELIVERED' || order.status === 'CANCELLED')) {
    const redis = getRedis();
    await redis.srem(REDIS_KEYS.riderActiveOrders(prevRiderId), order.id).catch(() => undefined);
  }

  // Never dispatch inside HTTP request — enqueue job in BullMQ when food is READY.
  if (order.status === 'READY' && !order.rider_id) {
    await enqueueDispatchJob(order.id, {
      attempt: 0,
      reason: 'order_ready',
      jobId: `dispatch-ready-${order.id}`,
    });
  }

  await publishOrderStatusChange(order, prevStatus).catch(() => undefined);
  return order;
}

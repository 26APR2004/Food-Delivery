import { getPool } from '../../db/pool.js';

export type DelayLabel =
  | 'RESTAURANT_SLOW'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDER_SLOW'
  | 'PAYMENT_DELAY'
  | 'CUSTOMER_CANCELLED'
  | 'ON_TIME';

export interface OrderEventForDelay {
  actor_role: string;
  from_status: string | null;
  to_status: string;
  metadata?: Record<string, unknown>;
  created_at: Date | string;
}

export interface DelayClassification {
  order_id: string;
  status: string;
  payment_status: string;
  classification: DelayLabel;
  explanation: string;
  metrics: {
    payment_wait_seconds: number | null;
    restaurant_accept_seconds: number | null;
    restaurant_prep_seconds: number | null;
    rider_dispatch_seconds: number | null;
    rider_pickup_seconds: number | null;
    rider_delivery_seconds: number | null;
  };
}

export const DELAY_THRESHOLDS = {
  paymentWaitSeconds: 5 * 60, // 5 min
  restaurantAcceptSeconds: 5 * 60, // 5 min
  restaurantPrepSeconds: 20 * 60, // 20 min
  riderDispatchSeconds: 3 * 60, // 3 min
  riderPickupSeconds: 15 * 60, // 15 min
  riderDeliverySeconds: 25 * 60, // 25 min
};

function toMs(val: Date | string | undefined): number | null {
  if (!val) return null;
  const ms = val instanceof Date ? val.getTime() : Date.parse(val);
  return Number.isFinite(ms) ? ms : null;
}

function diffSec(startMs: number | null, endMs: number | null): number | null {
  if (startMs === null || endMs === null) return null;
  return Math.max(0, Math.round((endMs - startMs) / 1000));
}

export function classifyOrderDelay(
  order: {
    id: string;
    status: string;
    payment_status: string;
    created_at: Date | string;
  },
  events: OrderEventForDelay[],
  nowMs = Date.now()
): DelayClassification {
  const placedMs = toMs(order.created_at);
  let paymentSucceededMs: number | null = null;
  let acceptedMs: number | null = null;
  let readyMs: number | null = null;
  let riderAssignedMs: number | null = null;
  let pickedUpMs: number | null = null;
  let deliveredMs: number | null = null;
  let cancelledEvent: OrderEventForDelay | null = null;

  for (const e of events) {
    const t = toMs(e.created_at);
    const evType = typeof e.metadata?.event === 'string' ? e.metadata.event : null;
    if (evType === 'payment.succeeded' && paymentSucceededMs === null) paymentSucceededMs = t;
    if (evType === 'RIDER_ASSIGNED' && riderAssignedMs === null) riderAssignedMs = t;
    if (e.to_status === 'ACCEPTED' && e.from_status === 'PLACED' && acceptedMs === null) acceptedMs = t;
    if (e.to_status === 'READY' && e.from_status === 'ACCEPTED' && readyMs === null) readyMs = t;
    if (e.to_status === 'PICKED_UP' && e.from_status === 'READY' && pickedUpMs === null) pickedUpMs = t;
    if (e.to_status === 'DELIVERED' && e.from_status === 'PICKED_UP' && deliveredMs === null) deliveredMs = t;
    if (e.to_status === 'CANCELLED') cancelledEvent = e;
  }

  const paymentWait = diffSec(placedMs, paymentSucceededMs ?? (order.payment_status === 'PENDING' && order.status === 'PLACED' ? nowMs : null));
  const restaurantAccept = paymentSucceededMs !== null ? diffSec(paymentSucceededMs, acceptedMs ?? (order.status === 'PLACED' ? nowMs : null)) : null;
  const restaurantPrep = acceptedMs !== null ? diffSec(acceptedMs, readyMs ?? (order.status === 'ACCEPTED' ? nowMs : null)) : null;
  const riderDispatch = readyMs !== null ? diffSec(readyMs, riderAssignedMs ?? (order.status === 'READY' ? nowMs : null)) : null;
  const riderPickup = riderAssignedMs !== null ? diffSec(riderAssignedMs, pickedUpMs ?? (order.status === 'READY' ? nowMs : null)) : null;
  const riderDelivery = pickedUpMs !== null ? diffSec(pickedUpMs, deliveredMs ?? (order.status === 'PICKED_UP' ? nowMs : null)) : null;

  const metrics = {
    payment_wait_seconds: paymentWait,
    restaurant_accept_seconds: restaurantAccept,
    restaurant_prep_seconds: restaurantPrep,
    rider_dispatch_seconds: riderDispatch,
    rider_pickup_seconds: riderPickup,
    rider_delivery_seconds: riderDelivery,
  };

  if (order.status === 'CANCELLED' && cancelledEvent?.actor_role === 'customer') {
    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      classification: 'CUSTOMER_CANCELLED',
      explanation: `Order was cancelled by the customer from status '${cancelledEvent.from_status ?? 'unknown'}'.`,
      metrics,
    };
  }

  if (paymentWait !== null && paymentWait > DELAY_THRESHOLDS.paymentWaitSeconds) {
    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      classification: 'PAYMENT_DELAY',
      explanation: `Payment confirmation took ${paymentWait}s (threshold: ${DELAY_THRESHOLDS.paymentWaitSeconds}s).`,
      metrics,
    };
  }

  if (riderDispatch !== null && riderDispatch > DELAY_THRESHOLDS.riderDispatchSeconds) {
    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      classification: 'NO_RIDER_AVAILABLE',
      explanation: `Order waited ${riderDispatch}s after READY for a rider assignment (threshold: ${DELAY_THRESHOLDS.riderDispatchSeconds}s).`,
      metrics,
    };
  }

  if (
    (restaurantAccept !== null && restaurantAccept > DELAY_THRESHOLDS.restaurantAcceptSeconds) ||
    (restaurantPrep !== null && restaurantPrep > DELAY_THRESHOLDS.restaurantPrepSeconds)
  ) {
    const parts: string[] = [];
    if (restaurantAccept !== null && restaurantAccept > DELAY_THRESHOLDS.restaurantAcceptSeconds) {
      parts.push(`accept took ${restaurantAccept}s`);
    }
    if (restaurantPrep !== null && restaurantPrep > DELAY_THRESHOLDS.restaurantPrepSeconds) {
      parts.push(`prep took ${restaurantPrep}s`);
    }
    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      classification: 'RESTAURANT_SLOW',
      explanation: `Restaurant exceeded delay threshold (${parts.join(', ')}).`,
      metrics,
    };
  }

  if (
    (riderPickup !== null && riderPickup > DELAY_THRESHOLDS.riderPickupSeconds) ||
    (riderDelivery !== null && riderDelivery > DELAY_THRESHOLDS.riderDeliverySeconds)
  ) {
    const parts: string[] = [];
    if (riderPickup !== null && riderPickup > DELAY_THRESHOLDS.riderPickupSeconds) {
      parts.push(`pickup took ${riderPickup}s`);
    }
    if (riderDelivery !== null && riderDelivery > DELAY_THRESHOLDS.riderDeliverySeconds) {
      parts.push(`delivery took ${riderDelivery}s`);
    }
    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      classification: 'RIDER_SLOW',
      explanation: `Rider exceeded travel threshold (${parts.join(', ')}).`,
      metrics,
    };
  }

  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    classification: 'ON_TIME',
    explanation: 'All recorded order stage durations are within normal thresholds.',
    metrics,
  };
}

export async function getDelayedOrdersReport() {
  const pool = getPool();
  const ordersRes = await pool.query<{
    id: string;
    status: string;
    payment_status: string;
    created_at: Date;
  }>(
    `SELECT id, status, payment_status, created_at
     FROM orders
     ORDER BY created_at DESC
     LIMIT 500`
  );

  if (ordersRes.rowCount === 0) {
    return { summary: {}, delayed_orders: [] };
  }

  const orderIds = ordersRes.rows.map((o) => o.id);
  const eventsRes = await pool.query<OrderEventForDelay & { order_id: string }>(
    `SELECT order_id, actor_role, from_status, to_status, metadata, created_at
     FROM order_events
     WHERE order_id = ANY($1::uuid[])
     ORDER BY created_at ASC, id ASC`,
    [orderIds]
  );

  const eventsByOrder = new Map<string, OrderEventForDelay[]>();
  for (const e of eventsRes.rows) {
    const list = eventsByOrder.get(e.order_id) ?? [];
    list.push(e);
    eventsByOrder.set(e.order_id, list);
  }

  const summary: Record<string, number> = {};
  const delayedOrders: DelayClassification[] = [];

  for (const order of ordersRes.rows) {
    const result = classifyOrderDelay(order, eventsByOrder.get(order.id) ?? []);
    if (result.classification !== 'ON_TIME') {
      delayedOrders.push(result);
      summary[result.classification] = (summary[result.classification] ?? 0) + 1;
    }
  }

  return {
    summary,
    total_delayed: delayedOrders.length,
    delayed_orders: delayedOrders,
  };
}

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { getPool } from '../src/db/pool.js';
import { dispatchOrder, acceptOffer } from '../src/modules/dispatch/dispatch.service.js';
import {
  authHeader,
  createAdminUser,
  createOrderViaApi,
  payOrderViaWebhook,
  resetState,
  seedActors,
  setupTestApp,
} from './helpers.js';

describe('M2 Orders, State Machine & Idempotency', () => {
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

  it('creates exactly ONE order under 20 parallel requests with the same Idempotency-Key', async () => {
    const actors = await seedActors({ customers: 1, restaurants: 1, riders: 0 });
    const key = 'same-idempotency-key-123';

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        createOrderViaApi(app, actors.customers[0].token, actors.restaurants[0].id, {
          idempotencyKey: key,
          total: 42.5,
        })
      )
    );

    for (const r of responses) {
      expect([200, 201]).toContain(r.statusCode);
      expect(r.json().total).toBe(42.5);
    }

    const ids = new Set(responses.map((r) => r.json().id));
    expect(ids.size).toBe(1);

    const countRes = await getPool().query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM orders');
    expect(countRes.rows[0].cnt).toBe(1);
  });

  it('enforces payment gate, legal transitions, role rules, and records order_events', async () => {
    const actors = await seedActors({ customers: 1, restaurants: 1, riders: 1 });
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];
    const admin = await createAdminUser();

    const createRes = await createOrderViaApi(app, customer.token, restaurant.id, { total: 30 });
    const order = createRes.json();
    expect(order.status).toBe('PLACED');
    expect(order.payment_status).toBe('PENDING');

    // Cannot move PLACED -> ACCEPTED before payment succeeds
    const unpaidAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(restaurant.token),
      payload: { status: 'ACCEPTED' },
    });
    expect(unpaidAccept.statusCode).toBe(409);
    expect(unpaidAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    // Cannot jump PLACED -> DELIVERED
    const illegalJump = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(admin.token),
      payload: { status: 'DELIVERED' },
    });
    expect(illegalJump.statusCode).toBe(409);
    expect(illegalJump.json().error.code).toBe('INVALID_TRANSITION');

    // Pay order
    const payRes = await payOrderViaWebhook(app, order.id, 30);
    expect(payRes.statusCode).toBe(200);

    // Restaurant moves PLACED -> ACCEPTED -> READY
    const accepted = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(restaurant.token),
      payload: { status: 'ACCEPTED' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().status).toBe('ACCEPTED');

    const ready = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(restaurant.token),
      payload: { status: 'READY' },
    });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().status).toBe('READY');

    // Dispatch & accept rider
    const dispatchRes = await dispatchOrder(order.id, { scheduleExpiry: false, scheduleRetry: false });
    expect(dispatchRes.status).toBe('OFFER_CREATED');
    if (dispatchRes.status !== 'OFFER_CREATED') return;
    await acceptOffer({ id: rider.id, role: 'rider' }, rider.id, dispatchRes.offerId);

    // Rider moves READY -> PICKED_UP -> DELIVERED
    const pickedUp = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(rider.token),
      payload: { status: 'PICKED_UP' },
    });
    expect(pickedUp.statusCode).toBe(200);
    expect(pickedUp.json().status).toBe('PICKED_UP');

    // Customer CANNOT cancel after PICKED_UP
    const customerCancelLate = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(customer.token),
      payload: { status: 'CANCELLED' },
    });
    expect(customerCancelLate.statusCode).toBe(403);

    const delivered = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(rider.token),
      payload: { status: 'DELIVERED' },
    });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.json().status).toBe('DELIVERED');

    // Nobody (even admin) can cancel DELIVERED
    const cancelDelivered = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(admin.token),
      payload: { status: 'CANCELLED' },
    });
    expect(cancelDelivered.statusCode).toBe(409);

    // Verify full audit trail in order_events
    const eventsRes = await getPool().query<{ from_status: string | null; to_status: string }>(
      `SELECT from_status, to_status FROM order_events WHERE order_id = $1 ORDER BY id ASC`,
      [order.id]
    );
    const transitions = eventsRes.rows.map((e) => `${e.from_status ?? 'NULL'}->${e.to_status}`);
    expect(transitions).toContain('NULL->PLACED');
    expect(transitions).toContain('PLACED->ACCEPTED');
    expect(transitions).toContain('ACCEPTED->READY');
    expect(transitions).toContain('READY->PICKED_UP');
    expect(transitions).toContain('PICKED_UP->DELIVERED');
  });

  it('frees rider capacity when an assigned order is cancelled (by customer before pickup or admin after)', async () => {
    const actors = await seedActors({ customers: 1, restaurants: 1, riders: 1, rider_capacity: 1 });
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];
    const admin = await createAdminUser();

    const o1 = (await createOrderViaApi(app, customer.token, restaurant.id, { total: 15 })).json();
    await payOrderViaWebhook(app, o1.id, 15);
    await app.inject({ method: 'POST', url: `/api/orders/${o1.id}/status`, headers: authHeader(restaurant.token), payload: { status: 'ACCEPTED' } });
    await app.inject({ method: 'POST', url: `/api/orders/${o1.id}/status`, headers: authHeader(restaurant.token), payload: { status: 'READY' } });

    const d1 = await dispatchOrder(o1.id, { scheduleExpiry: false, scheduleRetry: false });
    expect(d1.status).toBe('OFFER_CREATED');
    if (d1.status !== 'OFFER_CREATED') return;
    await acceptOffer({ id: rider.id, role: 'rider' }, rider.id, d1.offerId);

    // Second order cannot be dispatched while rider (capacity=1) holds o1
    const o2 = (await createOrderViaApi(app, customer.token, restaurant.id, { total: 20 })).json();
    await payOrderViaWebhook(app, o2.id, 20);
    await app.inject({ method: 'POST', url: `/api/orders/${o2.id}/status`, headers: authHeader(restaurant.token), payload: { status: 'ACCEPTED' } });
    await app.inject({ method: 'POST', url: `/api/orders/${o2.id}/status`, headers: authHeader(restaurant.token), payload: { status: 'READY' } });

    const d2Blocked = await dispatchOrder(o2.id, { scheduleExpiry: false, scheduleRetry: false });
    expect(d2Blocked.status).toBe('NO_RIDER_AVAILABLE');

    // Rider picks up o1; only admin can cancel now
    await app.inject({ method: 'POST', url: `/api/orders/${o1.id}/status`, headers: authHeader(rider.token), payload: { status: 'PICKED_UP' } });
    const adminCancel = await app.inject({
      method: 'POST',
      url: `/api/orders/${o1.id}/status`,
      headers: authHeader(admin.token),
      payload: { status: 'CANCELLED', reason: 'damaged bag' },
    });
    expect(adminCancel.statusCode).toBe(200);
    expect(adminCancel.json().rider_id).toBeNull();

    // Now rider capacity is freed — o2 can be offered!
    const d2After = await dispatchOrder(o2.id, { scheduleExpiry: false, scheduleRetry: false });
    expect(d2After.status).toBe('OFFER_CREATED');
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { getPool } from '../src/db/pool.js';
import {
  dispatchOrder,
  expireOffer,
  reconcileStuckOrders,
} from '../src/modules/dispatch/dispatch.service.js';
import {
  authHeader,
  createOrderViaApi,
  payOrderViaWebhook,
  resetState,
  seedActors,
  setupTestApp,
} from './helpers.js';

async function makeReadyOrder(
  app: FastifyInstance,
  customerToken: string,
  restaurantToken: string,
  restaurantId: string,
  opts: { total?: number; pickup?: { lat: number; lng: number } } = {}
) {
  const total = opts.total ?? 25;
  const order = (await createOrderViaApi(app, customerToken, restaurantId, { total, pickup: opts.pickup })).json();
  await payOrderViaWebhook(app, order.id, total);
  await app.inject({
    method: 'POST',
    url: `/api/orders/${order.id}/status`,
    headers: authHeader(restaurantToken),
    payload: { status: 'ACCEPTED' },
  });
  await app.inject({
    method: 'POST',
    url: `/api/orders/${order.id}/status`,
    headers: authHeader(restaurantToken),
    payload: { status: 'READY' },
  });
  return order;
}

describe('G1 / M4 Dispatch Concurrency Races & Invariants', () => {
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

  it('50 parallel dispatch workers for ONE order create EXACTLY one live offer', async () => {
    const actors = await seedActors({ riders: 10, restaurants: 1, customers: 1, rider_capacity: 2 });
    const order = await makeReadyOrder(
      app,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id
    );

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        dispatchOrder(order.id, { scheduleExpiry: false, scheduleRetry: false })
      )
    );

    const created = results.filter((r) => r.status === 'OFFER_CREATED');
    expect(created).toHaveLength(1);

    const dbOffers = await getPool().query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM offers WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')`,
      [order.id]
    );
    expect(dbOffers.rows[0].cnt).toBe(1);
  });

  it('20 parallel accept requests for ONE offer allow EXACTLY one success', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
    const rider = actors.riders[0];
    const order = await makeReadyOrder(
      app,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id
    );

    const d = await dispatchOrder(order.id, { scheduleExpiry: false, scheduleRetry: false });
    expect(d.status).toBe('OFFER_CREATED');
    if (d.status !== 'OFFER_CREATED') return;

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${d.offerId}/accept`,
          headers: authHeader(rider.token),
        })
      )
    );

    const succeeded = responses.filter((r) => r.statusCode === 200);
    const conflicts = responses.filter((r) => r.statusCode === 409);
    expect(succeeded).toHaveLength(1);
    expect(conflicts).toHaveLength(19);
    for (const c of conflicts) {
      expect(c.json().error.code).toBe('OFFER_EXPIRED');
    }

    const dbOrder = await getPool().query<{ rider_id: string }>(`SELECT rider_id FROM orders WHERE id = $1`, [order.id]);
    expect(dbOrder.rows[0].rider_id).toBe(rider.id);
  });

  it('capacity-2 rider offered 5 orders in parallel receives AT MOST 2 offers', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
    const rider = actors.riders[0];

    const orders = [];
    for (let i = 0; i < 5; i++) {
      orders.push(
        await makeReadyOrder(
          app,
          actors.customers[0].token,
          actors.restaurants[0].token,
          actors.restaurants[0].id,
          { total: 10 + i }
        )
      );
    }

    const results = await Promise.all(
      orders.map((o) => dispatchOrder(o.id, { scheduleExpiry: false, scheduleRetry: false }))
    );

    const created = results.filter((r) => r.status === 'OFFER_CREATED');
    const unavailable = results.filter((r) => r.status === 'NO_RIDER_AVAILABLE');
    expect(created).toHaveLength(2);
    expect(unavailable).toHaveLength(3);

    // Check GET /api/riders/:id/offers returns exact contract
    const offersRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider.id}/offers`,
      headers: authHeader(rider.token),
    });
    expect(offersRes.statusCode).toBe(200);
    expect(offersRes.json().offers).toHaveLength(2);
    for (const o of offersRes.json().offers) {
      expect(o).toMatchObject({ offer_id: expect.any(String), order_id: expect.any(String) });
    }
  });

  it('late accept after expiry returns 409 OFFER_EXPIRED and changes nothing', async () => {
    const actors = await seedActors({ riders: 2, restaurants: 1, customers: 1, rider_capacity: 2 });
    const order = await makeReadyOrder(
      app,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id
    );

    const d = await dispatchOrder(order.id, {
      scheduleExpiry: false,
      scheduleRetry: false,
      offerTtlSeconds: 1,
    });
    expect(d.status).toBe('OFFER_CREATED');
    if (d.status !== 'OFFER_CREATED') return;

    // Backdate offer expiry in DB to simulate elapsed TTL
    await getPool().query(`UPDATE offers SET expires_at = NOW() - interval '5 seconds' WHERE id = $1`, [d.offerId]);

    const lateRider = actors.riders.find((r) => r.id === d.riderId)!;
    const lateRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${lateRider.id}/offers/${d.offerId}/accept`,
      headers: authHeader(lateRider.token),
    });
    expect(lateRes.statusCode).toBe(409);
    expect(lateRes.json().error.code).toBe('OFFER_EXPIRED');

    // Offer should NOT be mutated by the rejected accept
    const offerCheck = await getPool().query<{ status: string }>(`SELECT status FROM offers WHERE id = $1`, [d.offerId]);
    expect(offerCheck.rows[0].status).toBe('PENDING');

    const orderCheck = await getPool().query<{ rider_id: string | null }>(`SELECT rider_id FROM orders WHERE id = $1`, [order.id]);
    expect(orderCheck.rows[0].rider_id).toBeNull();

    // Expiry sweeps it and re-dispatch skips the timed-out rider and offers to the 2nd rider
    const exp = await expireOffer(d.offerId, { enqueueNext: false });
    expect(exp.expired).toBe(true);

    const d2 = await dispatchOrder(order.id, { scheduleExpiry: false, scheduleRetry: false });
    expect(d2.status).toBe('OFFER_CREATED');
    if (d2.status === 'OFFER_CREATED') {
      expect(d2.riderId).not.toBe(d.riderId);
    }
  });

  it('reconciler recovers overdue PENDING offers and stuck READY orders after worker crash', async () => {
    const actors = await seedActors({ riders: 2, restaurants: 1, customers: 1 });
    const o1 = await makeReadyOrder(
      app,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id
    );
    const o2 = await makeReadyOrder(
      app,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id
    );

    const d1 = await dispatchOrder(o1.id, { scheduleExpiry: false, scheduleRetry: false });
    expect(d1.status).toBe('OFFER_CREATED');
    if (d1.status !== 'OFFER_CREATED') return;

    await getPool().query(`UPDATE offers SET expires_at = NOW() - interval '10 seconds' WHERE id = $1`, [d1.offerId]);

    // o2 has no offer at all (simulates crash before enqueue)
    const report = await reconcileStuckOrders({ enqueueJobs: false });
    expect(report.expiredOffers).toBe(1);
    expect(report.redispatchedOrders).toBe(2); // o1 (just expired) + o2 (never dispatched)
  });

  it('supports route batching preference when pickup points are close', async () => {
    const actors = await seedActors({ riders: 2, restaurants: 1, customers: 1, rider_capacity: 2 });
    const pickup = { lat: 12.9716, lng: 77.5946 };

    // Put rider 0 right at the pickup, rider 1 slightly further (400m away)
    await app.inject({
      method: 'POST',
      url: `/api/riders/${actors.riders[0].id}/location`,
      headers: authHeader(actors.riders[0].token),
      payload: { lat: 12.9716, lng: 77.5946 },
    });
    await app.inject({
      method: 'POST',
      url: `/api/riders/${actors.riders[1].id}/location`,
      headers: authHeader(actors.riders[1].token),
      payload: { lat: 12.9752, lng: 77.5946 },
    });

    const o1 = await makeReadyOrder(
      app,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id,
      { pickup }
    );
    const d1 = await dispatchOrder(o1.id, { scheduleExpiry: false, scheduleRetry: false });
    expect(d1.status).toBe('OFFER_CREATED');
    if (d1.status !== 'OFFER_CREATED') return;
    expect(d1.riderId).toBe(actors.riders[0].id);

    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${d1.riderId}/offers/${d1.offerId}/accept`,
      headers: authHeader(actors.riders[0].token),
    });
    expect(acceptRes.statusCode).toBe(200);

    // Second order at the exact same pickup -> rider 0 gets batching boost even when slightly moved
    await app.inject({
      method: 'POST',
      url: `/api/riders/${actors.riders[0].id}/location`,
      headers: authHeader(actors.riders[0].token),
      payload: { lat: 12.9760, lng: 77.5946 },
    });

    const o2 = await makeReadyOrder(
      app,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id,
      { pickup }
    );
    const d2 = await dispatchOrder(o2.id, { scheduleExpiry: false, scheduleRetry: false });
    expect(d2.status).toBe('OFFER_CREATED');
    if (d2.status === 'OFFER_CREATED') {
      expect(d2.batched).toBe(true);
      expect(d2.riderId).toBe(actors.riders[0].id);
    }
  });
});

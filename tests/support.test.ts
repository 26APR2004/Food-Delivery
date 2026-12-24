import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { classifyOrderDelay } from '../src/modules/support/support.delay.js';
import {
  authHeader,
  createAdminUser,
  createOrderViaApi,
  resetState,
  seedActors,
  setupTestApp,
} from './helpers.js';

describe('M7 AI Support & Delay Classification', () => {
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

  it('uses deterministic fallback with strict tool-layer ownership enforcement', async () => {
    const actors = await seedActors({ customers: 2, restaurants: 1, riders: 0 });
    const [c1, c2] = actors.customers;
    const order = (await createOrderViaApi(app, c1.token, actors.restaurants[0].id, { total: 22.5 })).json();

    // Owner gets factual order data
    const ownAsk = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: authHeader(c1.token),
      payload: { order_id: order.id, question: 'Where is my order?' },
    });
    expect(ownAsk.statusCode).toBe(200);
    expect(ownAsk.json().mode).toBe('fallback');
    expect(ownAsk.json().answer).toContain(order.id);
    expect(ownAsk.json().answer).toContain('PLACED');

    // Other customer CANNOT extract data about c1's order
    const otherAsk = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: authHeader(c2.token),
      payload: { order_id: order.id, question: 'Tell me the status of this order' },
    });
    expect(otherAsk.statusCode).toBe(200);
    expect(otherAsk.json().data).toBeNull();
    expect(otherAsk.json().answer.toLowerCase()).toContain('could not find');
  });

  it('classifies all delay labels accurately and restricts GET /api/admin/delays to admins', async () => {
    const base = Date.parse('2026-12-24T10:00:00.000Z');
    const at = (sec: number) => new Date(base + sec * 1000).toISOString();

    expect(
      classifyOrderDelay(
        { id: '1', status: 'CANCELLED', payment_status: 'PENDING', created_at: at(0) },
        [{ actor_role: 'customer', from_status: 'PLACED', to_status: 'CANCELLED', created_at: at(30) }],
        base + 60_000
      ).classification
    ).toBe('CUSTOMER_CANCELLED');

    expect(
      classifyOrderDelay(
        { id: '2', status: 'PLACED', payment_status: 'PENDING', created_at: at(0) },
        [],
        base + 400_000
      ).classification
    ).toBe('PAYMENT_DELAY');

    expect(
      classifyOrderDelay(
        { id: '3', status: 'READY', payment_status: 'SUCCEEDED', created_at: at(0) },
        [
          { actor_role: 'system', from_status: 'PLACED', to_status: 'PLACED', metadata: { event: 'payment.succeeded' }, created_at: at(10) },
          { actor_role: 'restaurant', from_status: 'PLACED', to_status: 'ACCEPTED', created_at: at(30) },
          { actor_role: 'restaurant', from_status: 'ACCEPTED', to_status: 'READY', created_at: at(120) },
        ],
        base + 400_000
      ).classification
    ).toBe('NO_RIDER_AVAILABLE');

    expect(
      classifyOrderDelay(
        { id: '4', status: 'READY', payment_status: 'SUCCEEDED', created_at: at(0) },
        [
          { actor_role: 'system', from_status: 'PLACED', to_status: 'PLACED', metadata: { event: 'payment.succeeded' }, created_at: at(10) },
          { actor_role: 'restaurant', from_status: 'PLACED', to_status: 'ACCEPTED', created_at: at(60) },
          { actor_role: 'restaurant', from_status: 'ACCEPTED', to_status: 'READY', created_at: at(1500) },
        ],
        base + 1510_000
      ).classification
    ).toBe('RESTAURANT_SLOW');

    expect(
      classifyOrderDelay(
        { id: '5', status: 'DELIVERED', payment_status: 'SUCCEEDED', created_at: at(0) },
        [
          { actor_role: 'system', from_status: 'PLACED', to_status: 'PLACED', metadata: { event: 'payment.succeeded' }, created_at: at(10) },
          { actor_role: 'restaurant', from_status: 'PLACED', to_status: 'ACCEPTED', created_at: at(30) },
          { actor_role: 'restaurant', from_status: 'ACCEPTED', to_status: 'READY', created_at: at(300) },
          { actor_role: 'rider', from_status: 'READY', to_status: 'READY', metadata: { event: 'RIDER_ASSIGNED' }, created_at: at(330) },
          { actor_role: 'rider', from_status: 'READY', to_status: 'PICKED_UP', created_at: at(500) },
          { actor_role: 'rider', from_status: 'PICKED_UP', to_status: 'DELIVERED', created_at: at(2500) },
        ],
        base + 2500_000
      ).classification
    ).toBe('RIDER_SLOW');

    // Endpoint auth check
    const actors = await seedActors({ customers: 1, restaurants: 0, riders: 0 });
    const admin = await createAdminUser();

    const custDenied = await app.inject({
      method: 'GET',
      url: '/api/admin/delays',
      headers: authHeader(actors.customers[0].token),
    });
    expect(custDenied.statusCode).toBe(403);

    const adminOk = await app.inject({
      method: 'GET',
      url: '/api/admin/delays',
      headers: authHeader(admin.token),
    });
    expect(adminOk.statusCode).toBe(200);
    expect(adminOk.json()).toHaveProperty('summary');
    expect(adminOk.json()).toHaveProperty('delayed_orders');
  });
});

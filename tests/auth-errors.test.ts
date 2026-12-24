import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { resetConfigCache } from '../src/config.js';
import { authHeader, createOrderViaApi, resetState, seedActors, setupTestApp } from './helpers.js';

describe('M1 Auth, Ownership, Error Format & Eval Gate', () => {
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

  it('returns consistent error envelope for 401, 404, 400', async () => {
    const noAuth = await app.inject({ method: 'GET', url: '/api/orders/00000000-0000-0000-0000-000000000001' });
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.json()).toMatchObject({
      error: { code: expect.any(String), message: expect.any(String) },
    });

    const badToken = await app.inject({
      method: 'GET',
      url: '/api/orders/00000000-0000-0000-0000-000000000001',
      headers: authHeader('not-a-jwt'),
    });
    expect(badToken.statusCode).toBe(401);
    expect(badToken.json().error.code).toBe('INVALID_TOKEN');

    const notFound = await app.inject({ method: 'GET', url: '/api/does-not-exist' });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.json().error.code).toBe('ROUTE_NOT_FOUND');

    const actors = await seedActors({ customers: 1, restaurants: 1, riders: 0 });
    const missingIdemp = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: authHeader(actors.customers[0].token),
      payload: { restaurant_id: actors.restaurants[0].id, total: 10 },
    });
    expect(missingIdemp.statusCode).toBe(400);
    expect(missingIdemp.json().error.code).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  it('enforces role and ownership across customers, restaurants, and riders', async () => {
    const actors = await seedActors({ customers: 2, restaurants: 2, riders: 2 });
    const [c1, c2] = actors.customers;
    const [rest1, rest2] = actors.restaurants;
    const [r1, r2] = actors.riders;

    const createRes = await createOrderViaApi(app, c1.token, rest1.id, { total: 19.99 });
    expect(createRes.statusCode).toBe(201);
    const order = createRes.json();

    // Customer 2 cannot read Customer 1's order
    const c2Read = await app.inject({
      method: 'GET',
      url: `/api/orders/${order.id}`,
      headers: authHeader(c2.token),
    });
    expect(c2Read.statusCode).toBe(403);

    // Restaurant 2 cannot view or mutate Restaurant 1's order
    const rest2Read = await app.inject({
      method: 'GET',
      url: `/api/orders/${order.id}`,
      headers: authHeader(rest2.token),
    });
    expect(rest2Read.statusCode).toBe(403);

    const rest2Update = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(rest2.token),
      payload: { status: 'ACCEPTED' },
    });
    expect(rest2Update.statusCode).toBe(403);

    // Rider 1 cannot view Rider 2's offers or update Rider 2's location
    const r1ViewR2Offers = await app.inject({
      method: 'GET',
      url: `/api/riders/${r2.id}/offers`,
      headers: authHeader(r1.token),
    });
    expect(r1ViewR2Offers.statusCode).toBe(403);

    const r1LocR2 = await app.inject({
      method: 'POST',
      url: `/api/riders/${r2.id}/location`,
      headers: authHeader(r1.token),
      payload: { lat: 12.97, lng: 77.59 },
    });
    expect(r1LocR2.statusCode).toBe(403);
  });

  it('serves OpenAPI UI at /docs and JSON schema at /docs/json', async () => {
    const docsJson = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(docsJson.statusCode).toBe(200);
    const spec = docsJson.json();
    expect(spec.openapi).toBeDefined();
    expect(spec.paths['/api/orders']).toBeDefined();
    expect(spec.paths['/api/payments/webhook']).toBeDefined();
  });

  it('creates actors via POST /api/eval/actors when enabled and rejects when disabled', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 3,
        restaurants: 2,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 3,
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.riders).toHaveLength(3);
    expect(body.riders[0]).toMatchObject({
      id: expect.any(String),
      token: expect.any(String),
      capacity: 3,
    });
    expect(body.restaurants).toHaveLength(2);
    expect(body.customers).toHaveLength(2);

    // Disable eval flag temporarily
    process.env.EVAL_ENABLED = 'false';
    resetConfigCache();
    try {
      const disabledRes = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.97, lng: 77.59 },
        },
      });
      expect(disabledRes.statusCode).toBe(404);
      expect(disabledRes.json().error.code).toBe('EVAL_DISABLED');
    } finally {
      process.env.EVAL_ENABLED = 'true';
      resetConfigCache();
    }
  });
});

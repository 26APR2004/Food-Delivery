import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { getPool } from '../src/db/pool.js';
import { createOrderViaApi, makeSignedWebhook, resetState, seedActors, setupTestApp } from './helpers.js';

describe('M6 Payment Webhook (HMAC, Replay Protection, Idempotency)', () => {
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

  it('rejects missing, invalid, wrong-secret, tampered raw body, and replayed (>5 min) signatures with 401', async () => {
    const actors = await seedActors({ customers: 1, restaurants: 1, riders: 0 });
    const order = (await createOrderViaApi(app, actors.customers[0].token, actors.restaurants[0].id, { total: 50 })).json();

    const body = {
      id: `evt_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 50 },
    };

    // Missing header
    const missing = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      payload: body,
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error.code).toBe('MISSING_SIGNATURE');

    // Wrong secret
    const wrongSecret = makeSignedWebhook(body, { secret: 'wrong_secret' });
    const badSecretRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': wrongSecret.signatureHeader },
      payload: wrongSecret.rawBody,
    });
    expect(badSecretRes.statusCode).toBe(401);
    expect(badSecretRes.json().error.code).toBe('INVALID_SIGNATURE');

    // Tampered whitespace (proves raw body HMAC is checked, not re-serialized JSON)
    const compact = makeSignedWebhook(body, { rawBody: JSON.stringify(body) });
    const prettyRaw = JSON.stringify(body, null, 2);
    const tamperedRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': compact.signatureHeader },
      payload: prettyRaw,
    });
    expect(tamperedRes.statusCode).toBe(401);

    // Replayed timestamp (> 5 min old)
    const oldTs = Math.floor(Date.now() / 1000) - 360;
    const stale = makeSignedWebhook(body, { timestamp: oldTs });
    const staleRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': stale.signatureHeader },
      payload: stale.rawBody,
    });
    expect(staleRes.statusCode).toBe(401);
    expect(staleRes.json().error.code).toBe('SIGNATURE_EXPIRED');
  });

  it('rejects amount mismatch with 422 and processes valid pretty-printed raw body idempotently', async () => {
    const actors = await seedActors({ customers: 1, restaurants: 1, riders: 0 });
    const order = (await createOrderViaApi(app, actors.customers[0].token, actors.restaurants[0].id, { total: 45.75 })).json();

    // Amount mismatch -> 422
    const badAmountBody = {
      id: `evt_mismatch_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 10.0 },
    };
    const badAmount = makeSignedWebhook(badAmountBody);
    const mismatchRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': badAmount.signatureHeader },
      payload: badAmount.rawBody,
    });
    expect(mismatchRes.statusCode).toBe(422);
    expect(mismatchRes.json().error.code).toBe('AMOUNT_MISMATCH');

    // Valid signature on pretty-printed raw JSON
    const eventId = `evt_ok_${crypto.randomUUID()}`;
    const validBody = {
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 45.75 },
    };
    const prettyRaw = JSON.stringify(validBody, null, 2);
    const signed = makeSignedWebhook(validBody, { rawBody: prettyRaw });

    const parallel = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          headers: { 'content-type': 'application/json', 'x-signature': signed.signatureHeader },
          payload: prettyRaw,
        })
      )
    );

    for (const r of parallel) {
      expect(r.statusCode).toBe(200);
      expect(r.json().received).toBe(true);
    }

    const dupCount = parallel.filter((r) => r.json().duplicate === true).length;
    expect(dupCount).toBe(4);

    const dbEvents = await getPool().query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM payments_events WHERE event_id = $1`,
      [eventId]
    );
    expect(dbEvents.rows[0].cnt).toBe(1);

    const orderCheck = await getPool().query<{ payment_status: string }>(
      `SELECT payment_status FROM orders WHERE id = $1`,
      [order.id]
    );
    expect(orderCheck.rows[0].payment_status).toBe('SUCCEEDED');
  });
});

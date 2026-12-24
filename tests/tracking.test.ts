import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { dispatchOrder } from '../src/modules/dispatch/dispatch.service.js';
import {
  authHeader,
  createOrderViaApi,
  payOrderViaWebhook,
  resetState,
  seedActors,
  setupTestApp,
} from './helpers.js';

function parseSseEvents(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  const blocks = raw.split('\n\n');
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    let event = '';
    let dataStr = '';
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) dataStr = line.slice(5).trim();
    }
    if (event && dataStr) {
      events.push({ event, data: JSON.parse(dataStr) });
    }
  }
  return events;
}

describe('M5 Live Tracking (SSE) & ETA', () => {
  let app: FastifyInstance;
  let baseUrl: string;

  beforeAll(async () => {
    app = await setupTestApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (typeof addr === 'object' && addr) {
      baseUrl = `http://127.0.0.1:${addr.port}`;
    } else {
      throw new Error('Failed to bind test server');
    }
  });

  beforeEach(async () => {
    await resetState();
  });

  afterAll(async () => {
    await app.close();
  });

  it('denies SSE tracking to another customer and streams snapshot + location + ETA + status to owner', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 1, customers: 2, rider_capacity: 2 });
    const [c1, c2] = actors.customers;
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];

    const pickup = { lat: 12.9716, lng: 77.5946 };
    const dropoff = { lat: 12.9916, lng: 77.6146 };

    const order = (
      await createOrderViaApi(app, c1.token, restaurant.id, { total: 35, pickup, dropoff })
    ).json();
    await payOrderViaWebhook(app, order.id, 35);
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(restaurant.token),
      payload: { status: 'ACCEPTED' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(restaurant.token),
      payload: { status: 'READY' },
    });

    const d = await dispatchOrder(order.id, { scheduleExpiry: false, scheduleRetry: false });
    expect(d.status).toBe('OFFER_CREATED');
    if (d.status !== 'OFFER_CREATED') return;

    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${d.offerId}/accept`,
      headers: authHeader(rider.token),
    });

    // Other customer gets 403
    const forbiddenResp = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { Authorization: `Bearer ${c2.token}` },
    });
    expect(forbiddenResp.status).toBe(403);

    // Owner connects to SSE stream
    const abort = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { Authorization: `Bearer ${c1.token}` },
      signal: abort.signal,
    });
    expect(sseResp.status).toBe(200);
    expect(sseResp.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const readChunkWithTimeout = async (ms = 2000) => {
      const result = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), ms)
        ),
      ]);
      if (result.value) {
        buffer += decoder.decode(result.value, { stream: true });
      }
    };

    // Initial snapshot
    await readChunkWithTimeout();
    expect(buffer).toContain('event: snapshot');

    // Rider sends location update -> customer should receive rider_location & eta_update (target: restaurant)
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: authHeader(rider.token),
      payload: { lat: 12.975, lng: 77.598, speed: 25 },
    });

    // Rider marks PICKED_UP -> customer should receive status_change & eta_update (target: customer)
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: authHeader(rider.token),
      payload: { status: 'PICKED_UP' },
    });

    for (let i = 0; i < 10; i++) {
      await readChunkWithTimeout(400);
      if (
        buffer.includes('PICKED_UP') &&
        buffer.includes('rider_location') &&
        buffer.includes('"target":"customer"')
      ) {
        break;
      }
    }

    abort.abort();
    await reader.cancel().catch(() => undefined);

    const events = parseSseEvents(buffer);
    const snapshot = events.find((e) => e.event === 'snapshot');
    const loc = events.find((e) => e.event === 'rider_location');
    const etas = events.filter((e) => e.event === 'eta_update');
    const pickupEvent = events.find((e) => e.event === 'status_change' && e.data.status === 'PICKED_UP');

    expect(snapshot).toBeDefined();
    expect(loc).toBeDefined();
    expect(loc?.data.lat).toBe(12.975);
    expect(pickupEvent).toBeDefined();
    expect(etas.some((e) => e.data.target === 'restaurant')).toBe(true);
    expect(etas.some((e) => e.data.target === 'customer')).toBe(true);
  });
});

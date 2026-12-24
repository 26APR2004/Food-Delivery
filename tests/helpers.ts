import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { runMigrations } from '../src/db/migrate.js';
import { getPool } from '../src/db/pool.js';
import { getRedis } from '../src/redis/client.js';
import { getConfig, resetConfigCache } from '../src/config.js';
import { computeWebhookSignature } from '../src/modules/payments/payments.service.js';
import { signToken } from '../src/modules/auth/auth.service.js';
import { createEvalActors } from '../src/modules/eval/eval.service.js';

process.env.NODE_ENV = 'test';
process.env.EVAL_ENABLED = 'true';
process.env.WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret-key-at-least-32-chars-long';
process.env.ANTHROPIC_API_KEY = '';
resetConfigCache();

export async function setupTestApp(opts: { disableRateLimit?: boolean } = {}): Promise<FastifyInstance> {
  await runMigrations();
  const app = await buildApp({ logger: false, disableRateLimit: opts.disableRateLimit ?? true });
  await app.ready();
  return app;
}

export async function resetState(): Promise<void> {
  const pool = getPool();
  await pool.query(
    `TRUNCATE TABLE payments_events, offers, order_events, orders, riders, restaurants, users RESTART IDENTITY CASCADE`
  );
  const redis = getRedis();
  await redis.flushdb();
}

export function authHeader(token: string) {
  return { authorization: `Bearer ${token}` };
}

export async function createAdminUser() {
  const id = crypto.randomUUID();
  await getPool().query(`INSERT INTO users (id, name, role) VALUES ($1, 'Admin', 'admin')`, [id]);
  return { id, token: signToken({ id, role: 'admin', name: 'Admin' }) };
}

export function makeSignedWebhook(
  bodyObj: Record<string, unknown>,
  opts: { secret?: string; timestamp?: number; rawBody?: string } = {}
) {
  const secret = opts.secret ?? getConfig().WEBHOOK_SECRET;
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const rawBody = opts.rawBody ?? JSON.stringify(bodyObj);
  const sig = computeWebhookSignature(secret, timestamp, rawBody);
  return {
    rawBody,
    signatureHeader: `t=${timestamp},v1=${sig}`,
  };
}

export async function seedActors(opts: {
  riders?: number;
  restaurants?: number;
  customers?: number;
  near?: { lat: number; lng: number };
  rider_capacity?: number;
} = {}) {
  return createEvalActors({
    riders: opts.riders ?? 2,
    restaurants: opts.restaurants ?? 1,
    customers: opts.customers ?? 1,
    near: opts.near ?? { lat: 12.9716, lng: 77.5946 },
    rider_capacity: opts.rider_capacity ?? 2,
  });
}

export async function createOrderViaApi(
  app: FastifyInstance,
  customerToken: string,
  restaurantId: string,
  opts: { idempotencyKey?: string; total?: number; pickup?: { lat: number; lng: number }; dropoff?: { lat: number; lng: number } } = {}
) {
  const key = opts.idempotencyKey ?? crypto.randomUUID();
  const payload = {
    restaurant_id: restaurantId,
    total: opts.total ?? 25.5,
    items: [{ name: 'Margherita Pizza', quantity: 1, unit_price: opts.total ?? 25.5 }],
    ...(opts.pickup ? { pickup_lat: opts.pickup.lat, pickup_lng: opts.pickup.lng } : {}),
    ...(opts.dropoff ? { dropoff_lat: opts.dropoff.lat, dropoff_lng: opts.dropoff.lng } : {}),
  };
  const res = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: {
      ...authHeader(customerToken),
      'idempotency-key': key,
    },
    payload,
  });
  return res;
}

export async function payOrderViaWebhook(app: FastifyInstance, orderId: string, amount: number, eventId?: string) {
  const body = {
    id: eventId ?? `evt_${crypto.randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  };
  const { rawBody, signatureHeader } = makeSignedWebhook(body);
  return app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: {
      'content-type': 'application/json',
      'x-signature': signatureHeader,
    },
    payload: rawBody,
  });
}

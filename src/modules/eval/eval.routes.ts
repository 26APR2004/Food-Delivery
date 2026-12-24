import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getConfig } from '../../config.js';
import { Errors } from '../../common/errors.js';
import { getPool } from '../../db/pool.js';
import { signToken } from '../auth/auth.service.js';
import { processPaymentWebhook } from '../payments/payments.service.js';
import { createEvalActors } from './eval.service.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

export async function evalRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval'],
        summary: 'Bulk-create test actors (enabled only when EVAL_ENABLED=true)',
        body: {
          type: 'object',
          required: ['near'],
          properties: {
            riders: { type: 'integer', minimum: 0, maximum: 500 },
            restaurants: { type: 'integer', minimum: 0, maximum: 200 },
            customers: { type: 'integer', minimum: 0, maximum: 500 },
            near: {
              type: 'object',
              required: ['lat', 'lng'],
              properties: {
                lat: { type: 'number' },
                lng: { type: 'number' },
              },
            },
            rider_capacity: { type: 'integer', minimum: 1, maximum: 20, default: 2 },
          },
        },
      },
    },
    async (req, reply) => {
      if (!getConfig().EVAL_ENABLED) {
        throw Errors.notFound('Eval endpoint is disabled', 'EVAL_DISABLED');
      }
      const body = evalActorsSchema.parse(req.body);
      const actors = await createEvalActors(body);
      reply.code(201).send(actors);
    }
  );

  // Dev/demo helper (gated by EVAL_ENABLED=true) so the dashboard UI never needs WEBHOOK_SECRET.
  app.post(
    '/api/eval/simulate-payment',
    {
      schema: {
        tags: ['Eval'],
        summary: 'Simulate a succeeded payment webhook (enabled only when EVAL_ENABLED=true)',
        body: {
          type: 'object',
          required: ['order_id', 'amount'],
          properties: {
            order_id: { type: 'string', format: 'uuid' },
            amount: { type: 'number', minimum: 0 },
          },
        },
      },
    },
    async (req, reply) => {
      if (!getConfig().EVAL_ENABLED) {
        throw Errors.notFound('Eval endpoint is disabled', 'EVAL_DISABLED');
      }
      const body = z
        .object({ order_id: z.string().uuid(), amount: z.number().nonnegative() })
        .parse(req.body);
      const result = await processPaymentWebhook({
        id: `eval_pay_${crypto.randomUUID()}`,
        type: 'payment.succeeded',
        data: body,
      });
      reply.send(result);
    }
  );

  // Dev/demo helper (gated by EVAL_ENABLED=true) to mint an admin JWT for viewing /api/admin/delays.
  app.post(
    '/api/eval/admin',
    {
      schema: {
        tags: ['Eval'],
        summary: 'Create a test admin JWT (enabled only when EVAL_ENABLED=true)',
      },
    },
    async (_req, reply) => {
      if (!getConfig().EVAL_ENABLED) {
        throw Errors.notFound('Eval endpoint is disabled', 'EVAL_DISABLED');
      }
      const id = crypto.randomUUID();
      await getPool().query(`INSERT INTO users (id, name, role) VALUES ($1, 'Demo Admin', 'admin')`, [id]);
      reply.code(201).send({
        id,
        token: signToken({ id, role: 'admin', name: 'Demo Admin' }, '7d'),
      });
    }
  );
}

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Errors } from '../../common/errors.js';
import { authenticate } from '../auth/auth.service.js';
import { createOrder, getOrderById, listOrdersForUser, transitionOrderStatus } from './orders.service.js';

const orderItemSchema = z.object({
  name: z.string().min(1).max(200),
  quantity: z.number().int().positive(),
  unit_price: z.number().nonnegative(),
});

const createOrderBodySchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(orderItemSchema).optional(),
  total: z.number().nonnegative().optional(),
  pickup_lat: z.number().min(-90).max(90).optional(),
  pickup_lng: z.number().min(-180).max(180).optional(),
  dropoff_lat: z.number().min(-90).max(90).optional(),
  dropoff_lng: z.number().min(-180).max(180).optional(),
  notes: z.string().max(1000).optional(),
});

const orderParamsSchema = z.object({
  id: z.string().uuid(),
});

const statusBodySchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(500).optional(),
});

export async function orderRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/orders',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Create a new order (idempotent)',
        description: 'Requires an Idempotency-Key header. Parallel duplicate requests with the same user and key return the original order.',
        security: [{ bearerAuth: [] }],
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string', description: 'Required: unique idempotency key per customer order' },
          },
        },
        body: {
          type: 'object',
          required: ['restaurant_id'],
          properties: {
            restaurant_id: { type: 'string', format: 'uuid' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                required: ['name', 'quantity', 'unit_price'],
                properties: {
                  name: { type: 'string' },
                  quantity: { type: 'integer', minimum: 1 },
                  unit_price: { type: 'number', minimum: 0 },
                },
              },
            },
            total: { type: 'number', minimum: 0 },
            pickup_lat: { type: 'number' },
            pickup_lng: { type: 'number' },
            dropoff_lat: { type: 'number' },
            dropoff_lng: { type: 'number' },
            notes: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const idempotencyKey = req.headers['idempotency-key'];
      if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
        throw Errors.badRequest('MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
      }
      const body = createOrderBodySchema.parse(req.body);
      const { order, created } = await createOrder(req.user!, idempotencyKey, body);
      reply.code(created ? 201 : 200).send(order);
    }
  );

  app.get(
    '/api/orders',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'List orders owned by or assigned to the authenticated user',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const orders = await listOrdersForUser(req.user!);
      reply.send({ orders });
    }
  );

  app.get(
    '/api/orders/:id',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Get an order by ID',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
      },
    },
    async (req, reply) => {
      const params = orderParamsSchema.parse(req.params);
      const order = await getOrderById(req.user!, params.id);
      reply.send(order);
    }
  );

  app.post(
    '/api/orders/:id/status',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Transition an order status',
        description:
          'Legal transitions: PLACED->ACCEPTED (requires payment), ACCEPTED->READY, READY->PICKED_UP, PICKED_UP->DELIVERED, and CANCELLED per role rules.',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
        body: {
          type: 'object',
          required: ['status'],
          properties: {
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            reason: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const params = orderParamsSchema.parse(req.params);
      const body = statusBodySchema.parse(req.body);
      const order = await transitionOrderStatus(req.user!, params.id, body.status, body.reason);
      reply.send(order);
    }
  );
}

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../auth/auth.service.js';
import { getRiderPendingOffers, updateRiderLocation } from './riders.service.js';
import { acceptOffer, declineOffer } from '../dispatch/dispatch.service.js';

const riderParamsSchema = z.object({
  id: z.string().uuid(),
});

const offerParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).nullable().optional(),
  speed: z.number().min(0).max(200).nullable().optional(),
});

export async function riderRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/riders/:id/location',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Riders'],
        summary: 'Update rider live location (writes to Redis GEO, not Postgres)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
        body: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number' },
            lng: { type: 'number' },
            heading: { type: 'number', nullable: true },
            speed: { type: 'number', nullable: true },
          },
        },
      },
    },
    async (req, reply) => {
      const params = riderParamsSchema.parse(req.params);
      const body = locationBodySchema.parse(req.body);
      const result = await updateRiderLocation(req.user!, params.id, body);
      reply.send(result);
    }
  );

  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Riders'],
        summary: 'List active pending offers for a rider',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              offers: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    offer_id: { type: 'string' },
                    order_id: { type: 'string' },
                    status: { type: 'string' },
                    expires_at: { type: 'string' },
                    distance_m: { type: 'number', nullable: true },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const params = riderParamsSchema.parse(req.params);
      const offers = await getRiderPendingOffers(req.user!, params.id);
      reply.send(offers);
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Riders'],
        summary: 'Atomically accept a dispatch offer',
        description:
          'Returns 409 OFFER_EXPIRED if the offer has expired, was already handled, or the order moved on.',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            offerId: { type: 'string', format: 'uuid' },
          },
          required: ['id', 'offerId'],
        },
      },
    },
    async (req, reply) => {
      const params = offerParamsSchema.parse(req.params);
      const result = await acceptOffer(req.user!, params.id, params.offerId);
      reply.send(result);
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Riders'],
        summary: 'Decline a pending offer and re-dispatch the order',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            offerId: { type: 'string', format: 'uuid' },
          },
          required: ['id', 'offerId'],
        },
      },
    },
    async (req, reply) => {
      const params = offerParamsSchema.parse(req.params);
      const result = await declineOffer(req.user!, params.id, params.offerId);
      reply.send(result);
    }
  );
}

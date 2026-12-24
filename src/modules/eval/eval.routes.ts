import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getConfig } from '../../config.js';
import { Errors } from '../../common/errors.js';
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
}

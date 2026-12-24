import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, requireRoles } from '../auth/auth.service.js';
import { askSupport } from './support.service.js';
import { getDelayedOrdersReport } from './support.delay.js';

const askBodySchema = z.object({
  order_id: z.string().uuid().optional(),
  question: z.string().min(1).max(2000),
});

export async function supportRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/support/ask',
    {
      preHandler: [authenticate, requireRoles('customer', 'admin')],
      schema: {
        tags: ['Support'],
        summary: 'Ask AI support about your order (uses Anthropic tool calling or deterministic fallback)',
        security: [{ bearerAuth: [] }],
        body: {
          type: 'object',
          required: ['question'],
          properties: {
            order_id: { type: 'string', format: 'uuid' },
            question: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const body = askBodySchema.parse(req.body);
      const result = await askSupport(req.user!, body);
      reply.send(result);
    }
  );

  app.get(
    '/api/admin/delays',
    {
      preHandler: [authenticate, requireRoles('admin')],
      schema: {
        tags: ['Admin'],
        summary: 'Classify delayed orders using order_events timestamps',
        security: [{ bearerAuth: [] }],
      },
    },
    async (_req, reply) => {
      const report = await getDelayedOrdersReport();
      reply.send(report);
    }
  );
}

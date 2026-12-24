import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Errors } from '../../common/errors.js';
import { processPaymentWebhook, verifyWebhookSignature } from './payments.service.js';

const webhookBodySchema = z.object({
  id: z.string().min(1).max(200),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().nonnegative(),
  }),
});

export async function paymentRoutes(app: FastifyInstance): Promise<void> {
  // Encapsulated scope so raw body preservation applies cleanly to the webhook route
  await app.register(async function webhookScope(scoped) {
    scoped.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      const rawBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
      req.rawBody = rawBuffer;
      try {
        const parsed = rawBuffer.length > 0 ? JSON.parse(rawBuffer.toString('utf8')) : {};
        done(null, parsed);
      } catch {
        done(Errors.badRequest('INVALID_JSON', 'Invalid JSON request body'), undefined);
      }
    });

    scoped.post(
      '/api/payments/webhook',
      {
        schema: {
          tags: ['Payments'],
          summary: 'Receive payment webhook with HMAC-SHA256 verification',
          description:
            'Requires header `X-Signature: t=<unix_seconds>,v1=<hex HMAC-SHA256(WEBHOOK_SECRET, "<t>.<raw_body>")>`. Replay window is 5 minutes. Processing is idempotent by event `id`.',
          headers: {
            type: 'object',
            properties: {
              'x-signature': {
                type: 'string',
                description: 'Required: t=<unix_seconds>,v1=<hex HMAC-SHA256>',
              },
            },
          },
          body: {
            type: 'object',
            required: ['id', 'type', 'data'],
            properties: {
              id: { type: 'string' },
              type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
              data: {
                type: 'object',
                required: ['order_id', 'amount'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  amount: { type: 'number', minimum: 0 },
                },
              },
            },
          },
        },
      },
      async (req, reply) => {
        const sigHeader = req.headers['x-signature'];
        const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');

        verifyWebhookSignature(typeof sigHeader === 'string' ? sigHeader : undefined, rawBody);

        const body = webhookBodySchema.parse(req.body);
        const result = await processPaymentWebhook(body);
        reply.code(200).send(result);
      }
    );
  });
}

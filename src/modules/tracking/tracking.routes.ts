import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getConfig } from '../../config.js';
import { Errors } from '../../common/errors.js';
import { authenticateSse } from '../auth/auth.service.js';
import { buildOrderSnapshot, subscribeOrderTracking } from './tracking.service.js';

const paramsSchema = z.object({
  id: z.string().uuid(),
});

function formatSseEvent(eventName: string, data: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function trackingRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/api/orders/:id/track',
    {
      preHandler: [authenticateSse],
      schema: {
        tags: ['Tracking'],
        summary: 'Live order tracking stream (Server-Sent Events)',
        description:
          'Only accessible by the order customer or an admin. Streams snapshot, status_change, rider_location, eta_update events and sends a `: heartbeat` comment every 15s.',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          properties: { id: { type: 'string', format: 'uuid' } },
          required: ['id'],
        },
      },
    },
    async (req, reply) => {
      const params = paramsSchema.parse(req.params);
      const snapshot = await buildOrderSnapshot(params.id);
      if (!snapshot) {
        throw Errors.notFound('Order not found', 'ORDER_NOT_FOUND');
      }

      const user = req.user!;
      if (user.role !== 'admin' && (user.role !== 'customer' || snapshot.order.customer_id !== user.id)) {
        throw Errors.forbidden('Only the order customer or an admin may track this order', 'TRACKING_FORBIDDEN');
      }

      const config = getConfig();

      // Hijack raw response for persistent SSE streaming
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const safeWrite = (chunk: string) => {
        if (!raw.writableEnded && !raw.destroyed) {
          raw.write(chunk);
        }
      };

      // Subscribe BEFORE sending snapshot to minimize missed events during connect
      const unsubscribe = await subscribeOrderTracking(params.id, (event) => {
        safeWrite(formatSseEvent(event.type, event.data));
      });

      // Re-fetch or send current snapshot immediately on connect
      safeWrite(formatSseEvent('snapshot', snapshot));

      const heartbeat = setInterval(() => {
        safeWrite(': heartbeat\n\n');
      }, config.SSE_HEARTBEAT_MS);

      let cleaned = false;
      const cleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(heartbeat);
        await unsubscribe();
        if (!raw.writableEnded) {
          raw.end();
        }
      };

      req.raw.on('close', () => {
        void cleanup();
      });
      req.raw.on('error', () => {
        void cleanup();
      });
    }
  );
}

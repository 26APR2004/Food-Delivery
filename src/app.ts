import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { ZodError } from 'zod';
import { getConfig } from './config.js';
import { AppError, Errors } from './common/errors.js';
import { getPool } from './db/pool.js';
import { getRedis } from './redis/client.js';
import { orderRoutes } from './modules/orders/orders.routes.js';
import { riderRoutes } from './modules/riders/riders.routes.js';
import { trackingRoutes } from './modules/tracking/tracking.routes.js';
import { paymentRoutes } from './modules/payments/payments.routes.js';
import { supportRoutes } from './modules/support/support.routes.js';
import { evalRoutes } from './modules/eval/eval.routes.js';
import { extractBearerToken, verifyToken } from './modules/auth/auth.service.js';

export interface BuildAppOptions {
  logger?: boolean;
  disableRateLimit?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const config = getConfig();

  const app = Fastify({
    logger:
      options.logger !== undefined
        ? options.logger
        : config.NODE_ENV !== 'test'
          ? { level: config.LOG_LEVEL }
          : false,
    ajv: {
      customOptions: {
        removeAdditional: false,
        coerceTypes: true,
      },
    },
  });

  app.decorateRequest('user', null);

  await app.register(cors, { origin: true });

  // OpenAPI / Swagger documentation at /docs
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description:
          'Food-delivery order dispatch, live SSE tracking, HMAC payment webhooks, and AI support backend.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
      tags: [
        { name: 'System', description: 'Health and readiness checks' },
        { name: 'Orders', description: 'Order creation, idempotency, and state machine' },
        { name: 'Riders', description: 'Live location updates and dispatch offers' },
        { name: 'Tracking', description: 'SSE live order tracking stream' },
        { name: 'Payments', description: 'Signed payment webhooks' },
        { name: 'Support', description: 'AI customer support assistant' },
        { name: 'Admin', description: 'Admin delay analytics' },
        { name: 'Eval', description: 'Test actor provisioning (gated by EVAL_ENABLED)' },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: false,
    },
  });

  // Bonus: per-user (when authenticated) and per-IP rate limiting
  if (!options.disableRateLimit) {
    await app.register(rateLimit, {
      global: true,
      max: config.RATE_LIMIT_MAX,
      timeWindow: config.RATE_LIMIT_WINDOW_MS,
      keyGenerator: (req) => {
        try {
          const token = extractBearerToken(req);
          if (token) {
            const user = verifyToken(token);
            return `user:${user.id}`;
          }
        } catch {
          // Fall back to IP for unauthenticated/invalid tokens
        }
        return `ip:${req.ip}`;
      },
      errorResponseBuilder: (_req, context) => ({
        statusCode: 429,
        ...Errors.tooManyRequests(
          `Rate limit exceeded. Try again in ${context.after}.`,
          { max: context.max, after: context.after }
        ).toResponse(),
      }),
    });
  }

  // ONE consistent error envelope everywhere
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send(err.toResponse());
    }

    if (err instanceof ZodError) {
      return reply.code(422).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: err.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
            code: i.code,
          })),
        },
      });
    }

    const fastifyErr = err as {
      statusCode?: number;
      code?: string;
      validation?: unknown;
      message?: string;
    };

    if (fastifyErr.validation) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: fastifyErr.message ?? 'Invalid request',
          details: fastifyErr.validation,
        },
      });
    }

    if (fastifyErr.statusCode === 429) {
      return reply.code(429).send(
        Errors.tooManyRequests(fastifyErr.message ?? 'Rate limit exceeded').toResponse()
      );
    }

    if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply.code(fastifyErr.statusCode).send({
        error: {
          code: fastifyErr.code ?? 'BAD_REQUEST',
          message: fastifyErr.message ?? 'Bad request',
          details: null,
        },
      });
    }

    app.log.error(err);
    return reply.code(500).send({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred',
        details: null,
      },
    });
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(
      Errors.notFound(`Route ${req.method} ${req.url} not found`, 'ROUTE_NOT_FOUND').toResponse()
    );
  });

  const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
  const serveStaticAsset = async (
    filename: string,
    contentType: string,
    reply: { type: (t: string) => { header: (k: string, v: string) => { send: (b: string) => unknown } } }
  ) => {
    const content = await fs.readFile(path.join(publicDir, filename), 'utf8');
    return reply.type(contentType).header('Cache-Control', 'no-cache').send(content);
  };

  for (const spaRoute of ['/', '/customer', '/restaurant', '/hotel', '/driver']) {
    app.get(spaRoute, { schema: { hide: true } }, async (_req, reply) => {
      return serveStaticAsset('index.html', 'text/html; charset=utf-8', reply);
    });
  }

  app.get('/assets/styles.css', { schema: { hide: true } }, async (_req, reply) => {
    return serveStaticAsset('styles.css', 'text/css; charset=utf-8', reply);
  });

  app.get('/assets/app.js', { schema: { hide: true } }, async (_req, reply) => {
    return serveStaticAsset('app.js', 'application/javascript; charset=utf-8', reply);
  });

  app.get('/favicon.ico', { schema: { hide: true } }, async (_req, reply) => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36"><circle cx="18" cy="20" r="12" fill="#e53935"/><path d="M18 7c1.5 2.5 5 2 6.5 1-1.5 2.5-3.5 3.5-6.5 3.5S13 10.5 11.5 8c1.5 1 5 1.5 6.5-1Z" fill="#16a34a"/><path d="M18 5v4" stroke="#15803d" stroke-width="2.2" stroke-linecap="round"/></svg>';
    return reply.type('image/svg+xml').send(svg);
  });

  app.get(
    '/api/info',
    {
      schema: {
        tags: ['System'],
        summary: 'API index with links to docs and health check',
      },
    },
    async (_req, reply) => {
      reply.send({
        service: 'Tomato Live API',
        status: 'ok',
        docs: '/docs',
        openapi: '/docs/json',
        health: '/health',
        endpoints: [
          'POST /api/orders',
          'GET /api/orders/:id',
          'POST /api/orders/:id/status',
          'GET /api/orders/:id/track',
          'POST /api/riders/:id/location',
          'GET /api/riders/:id/offers',
          'POST /api/riders/:id/offers/:offerId/accept',
          'POST /api/riders/:id/offers/:offerId/decline',
          'POST /api/payments/webhook',
          'POST /api/support/ask',
          'GET /api/admin/delays',
          'POST /api/eval/actors',
        ],
      });
    }
  );

  app.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Health check for API, Postgres, and Redis',
      },
    },
    async (_req, reply) => {
      try {
        await getPool().query('SELECT 1');
        await getRedis().ping();
        reply.send({ status: 'ok', service: 'tomato-live-api', timestamp: new Date().toISOString() });
      } catch (err) {
        reply.code(503).send({
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Dependency health check failed',
            details: (err as Error).message,
          },
        });
      }
    }
  );

  await app.register(orderRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(evalRoutes);

  return app;
}

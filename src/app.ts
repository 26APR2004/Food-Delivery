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

  app.get(
    '/',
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

import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),

  JWT_SECRET: z.string().min(16).default('dev-jwt-secret-change-me-in-production-min-32-chars'),
  JWT_EXPIRES_IN: z.string().default('7d'),

  DATABASE_URL: z.string().default('postgres://tomato:tomato@localhost:5432/tomato_live'),
  REDIS_URL: z.string().default('redis://localhost:6379'),

  WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  EVAL_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),

  ANTHROPIC_API_KEY: z.string().optional().default(''),
  ANTHROPIC_MODEL: z.string().default('claude-sonnet-4-20250514'),

  OFFER_TTL_SECONDS: z.coerce.number().positive().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().positive().default(60),
  DISPATCH_BASE_RADIUS_KM: z.coerce.number().positive().default(3),
  DISPATCH_MAX_RADIUS_KM: z.coerce.number().positive().default(25),
  SURGE_WAITING_ORDERS_THRESHOLD: z.coerce.number().int().positive().default(15),
  BATCH_PICKUP_RADIUS_METERS: z.coerce.number().positive().default(500),
  AVG_RIDER_SPEED_KMH: z.coerce.number().positive().default(20),

  SWEEPER_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  RECONCILER_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  SSE_HEARTBEAT_MS: z.coerce.number().int().positive().default(15000),

  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(1000),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
});

export type AppConfig = z.infer<typeof envSchema>;

let cachedConfig: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (!cachedConfig) {
    cachedConfig = envSchema.parse(process.env);
  }
  return cachedConfig;
}

export function resetConfigCache(): void {
  cachedConfig = null;
}

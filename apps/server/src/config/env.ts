import { z } from 'zod';

const BooleanFlagSchema = z
  .enum(['true', 'false'])
  .default('false')
  .transform((val) => val === 'true');

const BaseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  MYSQL_URL: z
    .string()
    .trim()
    .refine((val) => val.startsWith('mysql://') || val.startsWith('mysql2://'), {
      message: 'MYSQL_URL must be a valid mysql:// connection string',
    })
    .optional(),
  SESSION_SECRET: z
    .string()
    .min(16, 'SESSION_SECRET must be at least 16 characters long'),
  CONNECTOR_ENCRYPTION_KEY: z
    .string()
    .min(16, 'CONNECTOR_ENCRYPTION_KEY must be at least 16 characters long')
    .optional(),
  ENABLE_DEV_LOGIN: BooleanFlagSchema,
  CORS_ORIGIN: z.string().trim().min(1).optional(),
  PUBLIC_BASE_URL: z.string().trim().min(1).optional(),
  WS_TICKET_TTL_MS: z.coerce.number().int().positive().default(60_000),
  SESSION_TTL_MS: z.coerce.number().int().positive().default(7 * 24 * 60 * 60 * 1000),
  BOTS_LLM_MODEL: z.string().trim().min(1).default('claude-sonnet-4-6'),
  BOTS_SESSION_LEASE_TTL_MS: z.coerce.number().int().positive().default(5 * 60 * 1000),
  BOTS_RUN_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  BOTS_RUN_STALE_THRESHOLD_MS: z.coerce.number().int().positive().default(30_000),
  BOTS_RUN_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  BOTS_RUN_BUFFER_RETENTION_MS: z.coerce.number().int().positive().default(60_000),
  ANTHROPIC_API_KEY: z.string().trim().min(1).optional(),
  ANTHROPIC_AUTH_TOKEN: z.string().trim().min(1).optional(),
  ANTHROPIC_BASE_URL: z.string().trim().min(1).optional(),
  E2B_API_KEY: z.string().trim().min(1).optional(),
  E2B_TEMPLATE: z.string().trim().min(1).optional(),
  E2B_SANDBOX_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
  BOTS_SANDBOX_IDLE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(10 * 60 * 1000),
  MEMORY_PROVIDER: z
    .enum(['auto', 'mem0_cloud', 'in_memory', 'disabled'])
    .default('auto'),
  MEM0_API_KEY: z.string().trim().min(1).optional(),
  MEM0_HOST: z.string().trim().min(1).optional(),
});

export type ServerEnv = z.infer<typeof BaseEnvSchema>;

export interface ParseServerEnvOptions {
  requireMysql?: boolean;
}

export function parseServerEnv(
  rawEnv: Record<string, string | undefined>,
  options: ParseServerEnvOptions = {},
): ServerEnv {
  const parsed = BaseEnvSchema.superRefine((env, ctx) => {
    if (options.requireMysql && !env.MYSQL_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MYSQL_URL'],
        message: 'MYSQL_URL is required when starting server with MySQL persistence',
      });
    }
    if (env.NODE_ENV === 'production' && env.ENABLE_DEV_LOGIN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ENABLE_DEV_LOGIN'],
        message: 'ENABLE_DEV_LOGIN cannot be enabled in production',
      });
    }
    if (env.BOTS_RUN_STALE_THRESHOLD_MS <= env.BOTS_RUN_HEARTBEAT_INTERVAL_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BOTS_RUN_STALE_THRESHOLD_MS'],
        message:
          'BOTS_RUN_STALE_THRESHOLD_MS must be greater than BOTS_RUN_HEARTBEAT_INTERVAL_MS',
      });
    }
  }).safeParse(rawEnv);

  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid server environment configuration: ${formatted}`);
  }

  return parsed.data;
}

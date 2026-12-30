import {
  RunBudgetMaxSpendUsdSchema,
  RunBudgetMaxStepsSchema,
} from '@bots/protocol';
import { z } from 'zod';

const BooleanFlagSchema = z
  .enum(['true', 'false'])
  .default('false')
  .transform((val) => val === 'true');

const DefaultTrueBooleanFlagSchema = z
  .enum(['true', 'false'])
  .default('true')
  .transform((val) => val === 'true');

const INVALID_LLM_MODEL_ID_CHARS = /[\s\x00-\x1f\x7f]/;

export const LlmModelIdSchema = z
  .string()
  .trim()
  .min(1, 'Model identifier must not be empty')
  .refine((val) => !INVALID_LLM_MODEL_ID_CHARS.test(val), {
    message:
      'Model identifier must not contain whitespace or ASCII control characters',
  });

const STRICT_LLM_ENV_FIELDS = {
  BOTS_LLM_MODEL: LlmModelIdSchema.default('claude-sonnet-4-6'),
  BOTS_LLM_TIER_FAST: LlmModelIdSchema.optional(),
  BOTS_LLM_TIER_BALANCED: LlmModelIdSchema.optional(),
  BOTS_LLM_TIER_DEEP: LlmModelIdSchema.optional(),
  BOTS_GROUP_ROUTER_MODEL: LlmModelIdSchema.optional(),
};

export const STRICT_LLM_ENV_KEYS: ReadonlySet<string> = new Set(
  Object.keys(STRICT_LLM_ENV_FIELDS),
);

function parseStrictEnvNumber(val: unknown): unknown {
  if (typeof val === 'number') return val;
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (trimmed.length === 0) return Number.NaN;
  return Number(trimmed);
}

const EnvMaxStepsSchema = z.preprocess(
  (val) => (val === undefined ? undefined : parseStrictEnvNumber(val)),
  RunBudgetMaxStepsSchema,
);

const EnvMaxSpendUsdSchema = z.preprocess(
  (val) => (val === undefined ? undefined : parseStrictEnvNumber(val)),
  RunBudgetMaxSpendUsdSchema,
);

export interface RunBudgetDefaults {
  readonly interactiveMaxSteps: number;
  readonly interactiveMaxSpendUsd: number | null;
  readonly routineMaxSteps: number;
  readonly routineMaxSpendUsd: number | null;
}

export const DEFAULT_RUN_BUDGET_DEFAULTS: RunBudgetDefaults = {
  interactiveMaxSteps: 50,
  interactiveMaxSpendUsd: null,
  routineMaxSteps: 20,
  routineMaxSpendUsd: 1,
};

export function normalizeRunBudgetDefaults(
  defaults?: Partial<RunBudgetDefaults>,
): RunBudgetDefaults {
  return {
    interactiveMaxSteps:
      defaults?.interactiveMaxSteps ??
      DEFAULT_RUN_BUDGET_DEFAULTS.interactiveMaxSteps,
    interactiveMaxSpendUsd:
      defaults?.interactiveMaxSpendUsd !== undefined
        ? defaults.interactiveMaxSpendUsd
        : DEFAULT_RUN_BUDGET_DEFAULTS.interactiveMaxSpendUsd,
    routineMaxSteps:
      defaults?.routineMaxSteps ?? DEFAULT_RUN_BUDGET_DEFAULTS.routineMaxSteps,
    routineMaxSpendUsd:
      defaults?.routineMaxSpendUsd !== undefined
        ? defaults.routineMaxSpendUsd
        : DEFAULT_RUN_BUDGET_DEFAULTS.routineMaxSpendUsd,
  };
}

const STRICT_BUDGET_ENV_FIELDS = {
  BOTS_RUN_INTERACTIVE_MAX_STEPS: EnvMaxStepsSchema.default(
    DEFAULT_RUN_BUDGET_DEFAULTS.interactiveMaxSteps,
  ),
  BOTS_RUN_INTERACTIVE_MAX_SPEND_USD: EnvMaxSpendUsdSchema.optional(),
  BOTS_RUN_ROUTINE_MAX_STEPS: EnvMaxStepsSchema.default(
    DEFAULT_RUN_BUDGET_DEFAULTS.routineMaxSteps,
  ),
  BOTS_RUN_ROUTINE_MAX_SPEND_USD: EnvMaxSpendUsdSchema.default(
    DEFAULT_RUN_BUDGET_DEFAULTS.routineMaxSpendUsd ?? 1,
  ),
};

export const STRICT_BUDGET_ENV_KEYS: ReadonlySet<string> = new Set(
  Object.keys(STRICT_BUDGET_ENV_FIELDS),
);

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
  CHANNELS_ENABLED: DefaultTrueBooleanFlagSchema,
  BOTS_AUTO_APPROVE_ALL: BooleanFlagSchema,
  BOTS_BUILD_COMMIT: z.string().trim().min(1).optional(),
  CORS_ORIGIN: z.string().trim().min(1).optional(),
  PUBLIC_BASE_URL: z.string().trim().min(1).optional(),
  WS_TICKET_TTL_MS: z.coerce.number().int().positive().default(60_000),
  SESSION_TTL_MS: z.coerce.number().int().positive().default(7 * 24 * 60 * 60 * 1000),
  ...STRICT_LLM_ENV_FIELDS,
  BOTS_SESSION_LEASE_TTL_MS: z.coerce.number().int().positive().default(5 * 60 * 1000),
  BOTS_RUN_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  BOTS_RUN_STALE_THRESHOLD_MS: z.coerce.number().int().positive().default(30_000),
  BOTS_RUN_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  BOTS_RUN_BUFFER_RETENTION_MS: z.coerce.number().int().positive().default(60_000),
  ...STRICT_BUDGET_ENV_FIELDS,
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
  ATTACHMENT_STORAGE_DRIVER: z
    .enum(['auto', 's3', 'local', 'memory'])
    .default('auto'),
  ATTACHMENT_LOCAL_DIR: z.string().trim().min(1).default('./data/attachments'),
  ATTACHMENT_PUBLIC_BASE_URL: z.string().trim().min(1).optional(),
  ATTACHMENT_SIGNED_URL_TTL_SEC: z.coerce.number().int().positive().default(3600),
  ATTACHMENT_ORPHAN_TTL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(24 * 60 * 60 * 1000),
  ATTACHMENT_MAX_IMAGE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(20 * 1024 * 1024),
  ATTACHMENT_MAX_FILE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(100 * 1024 * 1024),
  ATTACHMENT_MAX_PER_MESSAGE: z.coerce.number().int().positive().default(10),
  ATTACHMENT_S3_ENDPOINT: z.string().trim().min(1).optional(),
  ATTACHMENT_S3_REGION: z.string().trim().min(1).default('us-east-1'),
  ATTACHMENT_S3_BUCKET: z.string().trim().min(1).optional(),
  ATTACHMENT_S3_ACCESS_KEY_ID: z.string().trim().min(1).optional(),
  ATTACHMENT_S3_SECRET_ACCESS_KEY: z.string().trim().min(1).optional(),
  ATTACHMENT_S3_FORCE_PATH_STYLE: BooleanFlagSchema,
  VOICE_STT_PROVIDER: z
    .enum(['auto', 'openai_compatible', 'disabled'])
    .default('auto'),
  VOICE_STT_BASE_URL: z.string().trim().min(1).optional(),
  VOICE_STT_API_KEY: z.string().trim().min(1).optional(),
  VOICE_STT_MODEL: z.string().trim().min(1).default('whisper-1'),
  VOICE_STT_MAX_AUDIO_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(10 * 1024 * 1024),
  VOICE_STT_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  PUSH_VAPID_PUBLIC_KEY: z.string().trim().min(1).optional(),
  PUSH_VAPID_PRIVATE_KEY: z.string().trim().min(1).optional(),
  PUSH_VAPID_SUBJECT: z.string().trim().min(1).optional(),
  GOOGLE_WORKSPACE_OAUTH_CLIENT_ID: z.string().trim().min(1).optional(),
  GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET: z.string().trim().min(1).optional(),
});

export type ServerEnv = z.infer<typeof BaseEnvSchema>;

export function resolveRunBudgetDefaultsFromEnv(
  env: Pick<
    ServerEnv,
    | 'BOTS_RUN_INTERACTIVE_MAX_STEPS'
    | 'BOTS_RUN_INTERACTIVE_MAX_SPEND_USD'
    | 'BOTS_RUN_ROUTINE_MAX_STEPS'
    | 'BOTS_RUN_ROUTINE_MAX_SPEND_USD'
  >,
): RunBudgetDefaults {
  return {
    interactiveMaxSteps: env.BOTS_RUN_INTERACTIVE_MAX_STEPS,
    interactiveMaxSpendUsd: env.BOTS_RUN_INTERACTIVE_MAX_SPEND_USD ?? null,
    routineMaxSteps: env.BOTS_RUN_ROUTINE_MAX_STEPS,
    routineMaxSpendUsd: env.BOTS_RUN_ROUTINE_MAX_SPEND_USD ?? null,
  };
}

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
    if (env.ATTACHMENT_STORAGE_DRIVER === 's3' && !env.ATTACHMENT_S3_BUCKET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ATTACHMENT_S3_BUCKET'],
        message:
          'ATTACHMENT_S3_BUCKET is required when ATTACHMENT_STORAGE_DRIVER is "s3"',
      });
    }
    if (
      env.VOICE_STT_PROVIDER === 'openai_compatible' &&
      !env.VOICE_STT_API_KEY &&
      !env.VOICE_STT_BASE_URL
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['VOICE_STT_API_KEY'],
        message:
          'Either VOICE_STT_API_KEY or VOICE_STT_BASE_URL is required when VOICE_STT_PROVIDER is "openai_compatible"',
      });
    }
    if (
      Boolean(env.GOOGLE_WORKSPACE_OAUTH_CLIENT_ID) !==
      Boolean(env.GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [
          env.GOOGLE_WORKSPACE_OAUTH_CLIENT_ID
            ? 'GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET'
            : 'GOOGLE_WORKSPACE_OAUTH_CLIENT_ID',
        ],
        message:
          'GOOGLE_WORKSPACE_OAUTH_CLIENT_ID and GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET must both be set or both omitted',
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

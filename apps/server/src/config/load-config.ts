import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RunBudgetMaxSpendUsdSchema,
  RunBudgetMaxStepsSchema,
} from '@bots/protocol';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  LlmModelIdSchema,
  STRICT_BUDGET_ENV_KEYS,
  STRICT_LLM_ENV_KEYS,
  parseServerEnv,
  type ParseServerEnvOptions,
  type ServerEnv,
} from './env.js';

const PRESERVE_EMPTY_ENV_KEYS: ReadonlySet<string> = new Set([
  ...STRICT_LLM_ENV_KEYS,
  ...STRICT_BUDGET_ENV_KEYS,
]);

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
// Works identically from apps/server/src/config and apps/server/dist/config.
const DEFAULT_WORKSPACE_ROOT = resolve(MODULE_DIR, '../../../..');

const OptionalNonEmptyStringSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional(),
);

const BotsYamlConfigSchema = z
  .object({
    server: z
      .object({
        host: OptionalNonEmptyStringSchema,
        port: z.number().int().min(0).max(65535).optional(),
        corsOrigin: OptionalNonEmptyStringSchema,
        publicBaseUrl: OptionalNonEmptyStringSchema,
      })
      .strict()
      .optional(),
    auth: z
      .object({
        sessionSecret: OptionalNonEmptyStringSchema,
        enableDevLogin: z.boolean().optional(),
        sessionTtlMs: z.number().int().positive().optional(),
        wsTicketTtlMs: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    database: z
      .object({
        mysqlUrl: OptionalNonEmptyStringSchema,
      })
      .strict()
      .optional(),
    llm: z
      .object({
        model: LlmModelIdSchema.optional(),
        routerModel: LlmModelIdSchema.optional(),
        tiers: z
          .object({
            fast: LlmModelIdSchema.optional(),
            balanced: LlmModelIdSchema.optional(),
            deep: LlmModelIdSchema.optional(),
          })
          .strict()
          .optional(),
        anthropic: z
          .object({
            baseUrl: OptionalNonEmptyStringSchema,
            apiKey: OptionalNonEmptyStringSchema,
            authToken: OptionalNonEmptyStringSchema,
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    sandbox: z
      .object({
        idleTimeoutMs: z.number().int().positive().optional(),
        e2b: z
          .object({
            apiKey: OptionalNonEmptyStringSchema,
            template: OptionalNonEmptyStringSchema,
            timeoutMs: z.number().int().positive().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    memory: z
      .object({
        provider: z
          .enum(['auto', 'mem0_cloud', 'in_memory', 'disabled'])
          .optional(),
        mem0: z
          .object({
            apiKey: OptionalNonEmptyStringSchema,
            host: OptionalNonEmptyStringSchema,
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    orchestrator: z
      .object({
        leaseTtlMs: z.number().int().positive().optional(),
        heartbeatIntervalMs: z.number().int().positive().optional(),
        staleThresholdMs: z.number().int().positive().optional(),
        sweepIntervalMs: z.number().int().positive().optional(),
        bufferRetentionMs: z.number().int().positive().optional(),
        budgets: z
          .object({
            interactiveMaxSteps: RunBudgetMaxStepsSchema.optional(),
            interactiveMaxSpendUsd: RunBudgetMaxSpendUsdSchema.nullable().optional(),
            routineMaxSteps: RunBudgetMaxStepsSchema.optional(),
            routineMaxSpendUsd: RunBudgetMaxSpendUsdSchema.optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    attachments: z
      .object({
        driver: z.enum(['auto', 's3', 'local', 'memory']).optional(),
        localDir: OptionalNonEmptyStringSchema,
        publicBaseUrl: OptionalNonEmptyStringSchema,
        signedUrlTtlSec: z.number().int().positive().optional(),
        orphanTtlMs: z.number().int().positive().optional(),
        maxImageBytes: z.number().int().positive().optional(),
        maxFileBytes: z.number().int().positive().optional(),
        maxPerMessage: z.number().int().positive().optional(),
        s3: z
          .object({
            endpoint: OptionalNonEmptyStringSchema,
            region: OptionalNonEmptyStringSchema,
            bucket: OptionalNonEmptyStringSchema,
            accessKeyId: OptionalNonEmptyStringSchema,
            secretAccessKey: OptionalNonEmptyStringSchema,
            forcePathStyle: z.boolean().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    channels: z
      .object({
        enabled: z.boolean().optional(),
      })
      .strict()
      .optional(),
    voice: z
      .object({
        stt: z
          .object({
            provider: z
              .enum(['auto', 'openai_compatible', 'disabled'])
              .optional(),
            baseUrl: OptionalNonEmptyStringSchema,
            apiKey: OptionalNonEmptyStringSchema,
            model: OptionalNonEmptyStringSchema,
            maxAudioBytes: z.number().int().positive().optional(),
            timeoutMs: z.number().int().positive().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    push: z
      .object({
        vapidPublicKey: OptionalNonEmptyStringSchema,
        vapidPrivateKey: OptionalNonEmptyStringSchema,
        subject: OptionalNonEmptyStringSchema,
      })
      .strict()
      .optional(),
    security: z
      .object({
        autoApproveAll: z.boolean().optional(),
      })
      .strict()
      .optional(),
    connectors: z
      .object({
        googleWorkspace: z
          .object({
            clientId: OptionalNonEmptyStringSchema,
            clientSecret: OptionalNonEmptyStringSchema,
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type BotsYamlConfig = z.infer<typeof BotsYamlConfigSchema>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMergeObjects(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const existing = result[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      result[key] = deepMergeObjects(existing, value);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function readYamlObject(filePath: string): Record<string, unknown> {
  const raw = readFileSync(filePath, 'utf8');
  const parsed: unknown = parseYaml(raw);
  if (parsed === null || parsed === undefined) {
    return {};
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid YAML config at "${filePath}": root must be a mapping`);
  }
  return parsed;
}

function resolveCandidateFiles(
  rootDir: string,
  baseEnv: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const explicitPath = baseEnv['CONFIG_PATH']?.trim();
  if (explicitPath) {
    const resolved = isAbsolute(explicitPath)
      ? explicitPath
      : resolve(rootDir, explicitPath);
    if (!existsSync(resolved)) {
      throw new Error(`CONFIG_PATH file does not exist: "${resolved}"`);
    }
    return [resolved];
  }

  const nodeEnv = baseEnv['NODE_ENV']?.trim() || 'development';
  const configDir = resolve(rootDir, 'config');
  const candidates = [
    resolve(configDir, `bots.${nodeEnv}.yaml`),
    resolve(configDir, 'bots.local.yaml'),
  ];
  return candidates.filter((filePath) => existsSync(filePath));
}

function yamlConfigToEnvMap(
  config: BotsYamlConfig,
): Record<string, string | undefined> {
  return {
    HOST: config.server?.host,
    PORT: config.server?.port !== undefined ? String(config.server.port) : undefined,
    CORS_ORIGIN: config.server?.corsOrigin,
    PUBLIC_BASE_URL: config.server?.publicBaseUrl,
    SESSION_SECRET: config.auth?.sessionSecret,
    ENABLE_DEV_LOGIN:
      config.auth?.enableDevLogin !== undefined
        ? String(config.auth.enableDevLogin)
        : undefined,
    SESSION_TTL_MS:
      config.auth?.sessionTtlMs !== undefined
        ? String(config.auth.sessionTtlMs)
        : undefined,
    WS_TICKET_TTL_MS:
      config.auth?.wsTicketTtlMs !== undefined
        ? String(config.auth.wsTicketTtlMs)
        : undefined,
    MYSQL_URL: config.database?.mysqlUrl,
    BOTS_LLM_MODEL: config.llm?.model,
    BOTS_LLM_TIER_FAST: config.llm?.tiers?.fast,
    BOTS_LLM_TIER_BALANCED: config.llm?.tiers?.balanced,
    BOTS_LLM_TIER_DEEP: config.llm?.tiers?.deep,
    BOTS_GROUP_ROUTER_MODEL: config.llm?.routerModel,
    ANTHROPIC_BASE_URL: config.llm?.anthropic?.baseUrl,
    ANTHROPIC_API_KEY: config.llm?.anthropic?.apiKey,
    ANTHROPIC_AUTH_TOKEN: config.llm?.anthropic?.authToken,
    E2B_API_KEY: config.sandbox?.e2b?.apiKey,
    E2B_TEMPLATE: config.sandbox?.e2b?.template,
    E2B_SANDBOX_TIMEOUT_MS:
      config.sandbox?.e2b?.timeoutMs !== undefined
        ? String(config.sandbox.e2b.timeoutMs)
        : undefined,
    BOTS_SANDBOX_IDLE_TIMEOUT_MS:
      config.sandbox?.idleTimeoutMs !== undefined
        ? String(config.sandbox.idleTimeoutMs)
        : undefined,
    MEMORY_PROVIDER: config.memory?.provider,
    MEM0_API_KEY: config.memory?.mem0?.apiKey,
    MEM0_HOST: config.memory?.mem0?.host,
    BOTS_SESSION_LEASE_TTL_MS:
      config.orchestrator?.leaseTtlMs !== undefined
        ? String(config.orchestrator.leaseTtlMs)
        : undefined,
    BOTS_RUN_HEARTBEAT_INTERVAL_MS:
      config.orchestrator?.heartbeatIntervalMs !== undefined
        ? String(config.orchestrator.heartbeatIntervalMs)
        : undefined,
    BOTS_RUN_STALE_THRESHOLD_MS:
      config.orchestrator?.staleThresholdMs !== undefined
        ? String(config.orchestrator.staleThresholdMs)
        : undefined,
    BOTS_RUN_SWEEP_INTERVAL_MS:
      config.orchestrator?.sweepIntervalMs !== undefined
        ? String(config.orchestrator.sweepIntervalMs)
        : undefined,
    BOTS_RUN_BUFFER_RETENTION_MS:
      config.orchestrator?.bufferRetentionMs !== undefined
        ? String(config.orchestrator.bufferRetentionMs)
        : undefined,
    BOTS_RUN_INTERACTIVE_MAX_STEPS:
      config.orchestrator?.budgets?.interactiveMaxSteps !== undefined
        ? String(config.orchestrator.budgets.interactiveMaxSteps)
        : undefined,
    BOTS_RUN_INTERACTIVE_MAX_SPEND_USD:
      config.orchestrator?.budgets?.interactiveMaxSpendUsd !== undefined &&
      config.orchestrator.budgets.interactiveMaxSpendUsd !== null
        ? String(config.orchestrator.budgets.interactiveMaxSpendUsd)
        : undefined,
    BOTS_RUN_ROUTINE_MAX_STEPS:
      config.orchestrator?.budgets?.routineMaxSteps !== undefined
        ? String(config.orchestrator.budgets.routineMaxSteps)
        : undefined,
    BOTS_RUN_ROUTINE_MAX_SPEND_USD:
      config.orchestrator?.budgets?.routineMaxSpendUsd !== undefined
        ? String(config.orchestrator.budgets.routineMaxSpendUsd)
        : undefined,
    ATTACHMENT_STORAGE_DRIVER: config.attachments?.driver,
    ATTACHMENT_LOCAL_DIR: config.attachments?.localDir,
    ATTACHMENT_PUBLIC_BASE_URL: config.attachments?.publicBaseUrl,
    ATTACHMENT_SIGNED_URL_TTL_SEC:
      config.attachments?.signedUrlTtlSec !== undefined
        ? String(config.attachments.signedUrlTtlSec)
        : undefined,
    ATTACHMENT_ORPHAN_TTL_MS:
      config.attachments?.orphanTtlMs !== undefined
        ? String(config.attachments.orphanTtlMs)
        : undefined,
    ATTACHMENT_MAX_IMAGE_BYTES:
      config.attachments?.maxImageBytes !== undefined
        ? String(config.attachments.maxImageBytes)
        : undefined,
    ATTACHMENT_MAX_FILE_BYTES:
      config.attachments?.maxFileBytes !== undefined
        ? String(config.attachments.maxFileBytes)
        : undefined,
    ATTACHMENT_MAX_PER_MESSAGE:
      config.attachments?.maxPerMessage !== undefined
        ? String(config.attachments.maxPerMessage)
        : undefined,
    ATTACHMENT_S3_ENDPOINT: config.attachments?.s3?.endpoint,
    ATTACHMENT_S3_REGION: config.attachments?.s3?.region,
    ATTACHMENT_S3_BUCKET: config.attachments?.s3?.bucket,
    ATTACHMENT_S3_ACCESS_KEY_ID: config.attachments?.s3?.accessKeyId,
    ATTACHMENT_S3_SECRET_ACCESS_KEY: config.attachments?.s3?.secretAccessKey,
    ATTACHMENT_S3_FORCE_PATH_STYLE:
      config.attachments?.s3?.forcePathStyle !== undefined
        ? String(config.attachments.s3.forcePathStyle)
        : undefined,
    CHANNELS_ENABLED:
      config.channels?.enabled !== undefined
        ? String(config.channels.enabled)
        : undefined,
    VOICE_STT_PROVIDER: config.voice?.stt?.provider,
    VOICE_STT_BASE_URL: config.voice?.stt?.baseUrl,
    VOICE_STT_API_KEY: config.voice?.stt?.apiKey,
    VOICE_STT_MODEL: config.voice?.stt?.model,
    VOICE_STT_MAX_AUDIO_BYTES:
      config.voice?.stt?.maxAudioBytes !== undefined
        ? String(config.voice.stt.maxAudioBytes)
        : undefined,
    VOICE_STT_TIMEOUT_MS:
      config.voice?.stt?.timeoutMs !== undefined
        ? String(config.voice.stt.timeoutMs)
        : undefined,
    PUSH_VAPID_PUBLIC_KEY: config.push?.vapidPublicKey,
    PUSH_VAPID_PRIVATE_KEY: config.push?.vapidPrivateKey,
    PUSH_VAPID_SUBJECT: config.push?.subject,
    BOTS_AUTO_APPROVE_ALL:
      config.security?.autoApproveAll !== undefined
        ? String(config.security.autoApproveAll)
        : undefined,
    GOOGLE_WORKSPACE_OAUTH_CLIENT_ID:
      config.connectors?.googleWorkspace?.clientId,
    GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET:
      config.connectors?.googleWorkspace?.clientSecret,
  };
}

function omitUndefinedEntries(
  source: Readonly<Record<string, string | undefined>>,
  preserveEmptyKeys?: ReadonlySet<string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' &&
        (entry[1].length > 0 || (preserveEmptyKeys?.has(entry[0]) ?? false)),
    ),
  );
}

export interface LoadServerConfigOptions extends ParseServerEnvOptions {
  readonly rootDir?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly defaults?: Readonly<Record<string, string | undefined>>;
}

export interface LoadedServerConfig {
  readonly env: ServerEnv;
  readonly loadedFiles: readonly string[];
}

export function loadServerConfig(
  options: LoadServerConfigOptions = {},
): LoadedServerConfig {
  const rootDir = options.rootDir ?? DEFAULT_WORKSPACE_ROOT;
  const baseEnv = options.baseEnv ?? process.env;
  const loadedFiles = resolveCandidateFiles(rootDir, baseEnv);

  const mergedYamlRaw = loadedFiles.reduce<Record<string, unknown>>(
    (acc, filePath) => deepMergeObjects(acc, readYamlObject(filePath)),
    {},
  );

  const parsedYaml = BotsYamlConfigSchema.safeParse(mergedYamlRaw);
  if (!parsedYaml.success) {
    const formatted = parsedYaml.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid YAML configuration: ${formatted}`);
  }

  const mergedEnv: Record<string, string | undefined> = {
    ...omitUndefinedEntries(options.defaults ?? {}),
    ...omitUndefinedEntries(yamlConfigToEnvMap(parsedYaml.data)),
    ...omitUndefinedEntries(baseEnv, PRESERVE_EMPTY_ENV_KEYS),
  };

  const env = parseServerEnv(mergedEnv, {
    requireMysql: options.requireMysql,
  });

  return {
    env,
    loadedFiles,
  };
}

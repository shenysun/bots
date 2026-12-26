import { z } from 'zod';
import { BotDtoSchema } from './domain.js';
import { utf8ByteLength } from './execution.js';
import type { MachineToolName } from './machine.js';

export const EXECUTION_SECRET_NAME_REGEX = /^[A-Z][A-Z0-9_]{1,63}$/;
export const EXECUTION_SECRET_VALUE_MIN_CHARS = 4;
export const EXECUTION_SECRET_VALUE_MAX_BYTES = 4096;
export const EXECUTION_SECRET_DESCRIPTION_MAX_CHARS = 200;
export const MAX_SHELL_SECRETS_PER_CALL = 20;

export const RESERVED_EXECUTION_SECRET_NAMES: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'TMPDIR',
  'TEMP',
  'TMP',
  'IFS',
  'ENV',
  'BASH_ENV',
  'CDPATH',
  'GLOBIGNORE',
  'PS1',
  'PS4',
  'PROMPT_COMMAND',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PERL5OPT',
  'RUBYOPT',
  'JAVA_TOOL_OPTIONS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

export const RESERVED_EXECUTION_SECRET_PREFIXES: readonly string[] = [
  'LD_',
  'DYLD_',
  'BASH_FUNC_',
  'BOTS_',
  'CLAUDE_',
  'ANTHROPIC_',
  'E2B_',
];

export function isReservedExecutionSecretName(name: string): boolean {
  if (RESERVED_EXECUTION_SECRET_NAMES.has(name)) {
    return true;
  }
  return RESERVED_EXECUTION_SECRET_PREFIXES.some((prefix) =>
    name.startsWith(prefix),
  );
}

export const ExecutionSecretNameSchema = z
  .string()
  .regex(
    EXECUTION_SECRET_NAME_REGEX,
    'Secret name must match /^[A-Z][A-Z0-9_]{1,63}$/',
  )
  .refine(
    (name) => !isReservedExecutionSecretName(name),
    'Secret name is reserved by the OS, runtime, or proxy environment',
  );

export const ExecutionSecretValueSchema = z
  .string()
  .min(
    EXECUTION_SECRET_VALUE_MIN_CHARS,
    `Secret value must be at least ${EXECUTION_SECRET_VALUE_MIN_CHARS} characters`,
  )
  .refine(
    (value) => !value.includes('\0'),
    'Secret value must not contain NUL bytes',
  )
  .refine(
    (value) => utf8ByteLength(value) <= EXECUTION_SECRET_VALUE_MAX_BYTES,
    `Secret value must be at most ${EXECUTION_SECRET_VALUE_MAX_BYTES} UTF-8 bytes`,
  );

export function sanitizeExecutionSecretDescription(input: string): string {
  return input
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, EXECUTION_SECRET_DESCRIPTION_MAX_CHARS);
}

export const ExecutionSecretTargetScopeSchema = z.enum([
  'both',
  'cloud_sandbox',
  'desktop_host',
]);

export type ExecutionSecretTargetScope = z.infer<
  typeof ExecutionSecretTargetScopeSchema
>;

export const ExecutionSecretDtoSchema = z.object({
  id: z.string().min(1),
  name: ExecutionSecretNameSchema,
  description: z.string().max(EXECUTION_SECRET_DESCRIPTION_MAX_CHARS),
  targetScope: ExecutionSecretTargetScopeSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type ExecutionSecretDto = z.infer<typeof ExecutionSecretDtoSchema>;

export const SecretsListParamsSchema = z.object({}).optional();
export const SecretsListResultSchema = z.object({
  secrets: z.array(ExecutionSecretDtoSchema),
});

export const SecretsCreateParamsSchema = z.object({
  name: ExecutionSecretNameSchema,
  value: ExecutionSecretValueSchema,
  description: z.string().max(EXECUTION_SECRET_DESCRIPTION_MAX_CHARS).optional(),
  targetScope: ExecutionSecretTargetScopeSchema.optional(),
});
export const SecretsCreateResultSchema = z.object({
  secret: ExecutionSecretDtoSchema,
});

export const SecretsUpdateParamsSchema = z.object({
  secretId: z.string().trim().min(1),
  name: ExecutionSecretNameSchema.optional(),
  value: ExecutionSecretValueSchema.optional(),
  description: z.string().max(EXECUTION_SECRET_DESCRIPTION_MAX_CHARS).optional(),
  targetScope: ExecutionSecretTargetScopeSchema.optional(),
});
export const SecretsUpdateResultSchema = z.object({
  secret: ExecutionSecretDtoSchema,
});

export const SecretsDeleteParamsSchema = z.object({
  secretId: z.string().trim().min(1),
});
export const SecretsDeleteResultSchema = z.object({
  deleted: z.literal(true),
  secretId: z.string().min(1),
});

export const BotsSetSecretsParamsSchema = z.object({
  botId: z.string().trim().min(1),
  secretIds: z.array(z.string().trim().min(1)).max(50),
});
export const BotsSetSecretsResultSchema = z.object({
  bot: BotDtoSchema,
});

export const SecretsUpdatedPayloadSchema = z.object({
  secrets: z.array(ExecutionSecretDtoSchema),
});
export type SecretsUpdatedPayload = z.infer<typeof SecretsUpdatedPayloadSchema>;

export const SecretNamesArraySchema = z
  .array(ExecutionSecretNameSchema)
  .max(MAX_SHELL_SECRETS_PER_CALL)
  .refine(
    (names) => new Set(names).size === names.length,
    'Duplicate secret names are not allowed',
  );

export const EXECUTION_SECRET_BASE64_MIN_CHARS = 6;

export interface SecretScrubEntry {
  readonly name: string;
  readonly value: string;
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const utf8Encoder = new TextEncoder();

function encodeUtf8Base64(text: string): string {
  const bytes = utf8Encoder.encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >> 18) & 0x3f]!;
    out += BASE64_ALPHABET[(triple >> 12) & 0x3f]!;
    out += hasB1 ? BASE64_ALPHABET[(triple >> 6) & 0x3f]! : '=';
    out += hasB2 ? BASE64_ALPHABET[triple & 0x3f]! : '=';
  }
  return out;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectSecretVariants(value: string): string[] {
  const variants = new Set<string>([value]);
  try {
    const urlEncoded = encodeURIComponent(value);
    if (urlEncoded.length > 0) {
      variants.add(urlEncoded);
    }
  } catch {
    // Ignore lone UTF-16 surrogates that encodeURIComponent rejects.
  }
  if (value.length >= EXECUTION_SECRET_BASE64_MIN_CHARS) {
    const paddedBase64 = encodeUtf8Base64(value);
    const unpaddedBase64 = paddedBase64.replace(/=+$/, '');
    if (paddedBase64.length > 0) {
      variants.add(paddedBase64);
    }
    if (unpaddedBase64.length > 0) {
      variants.add(unpaddedBase64);
    }
  }
  const jsonEscaped = JSON.stringify(value).slice(1, -1);
  if (jsonEscaped.length > 0) {
    variants.add(jsonEscaped);
  }
  return [...variants];
}

export function scrubSecrets(
  text: string,
  secrets: readonly SecretScrubEntry[],
): string {
  if (!text || secrets.length === 0) {
    return text;
  }

  const replacementByNeedle = new Map<string, string>();
  for (const secret of secrets) {
    if (!secret.value) {
      continue;
    }
    const marker = `[REDACTED:${secret.name}]`;
    for (const needle of collectSecretVariants(secret.value)) {
      if (!replacementByNeedle.has(needle)) {
        replacementByNeedle.set(needle, marker);
      }
    }
  }

  if (replacementByNeedle.size === 0) {
    return text;
  }

  const sortedNeedles = [...replacementByNeedle.keys()].sort(
    (a, b) => b.length - a.length,
  );
  const pattern = new RegExp(sortedNeedles.map(escapeRegExp).join('|'), 'g');
  return text.replace(
    pattern,
    (match) => replacementByNeedle.get(match) ?? match,
  );
}

export function scrubErrorMessage(
  message: string,
  secrets: readonly SecretScrubEntry[],
): string {
  return scrubSecrets(message, secrets);
}

export function scrubShellResult<T extends { stdout: string; stderr: string }>(
  result: T,
  secrets: readonly SecretScrubEntry[],
): T {
  if (secrets.length === 0) return result;
  return {
    ...result,
    stdout: scrubSecrets(result.stdout, secrets),
    stderr: scrubSecrets(result.stderr, secrets),
  };
}

export function scrubReadFileResult<T extends { content: string }>(
  result: T,
  secrets: readonly SecretScrubEntry[],
): T {
  if (secrets.length === 0) return result;
  return {
    ...result,
    content: scrubSecrets(result.content, secrets),
  };
}

export function scrubSearchContentResult<
  T extends { matches: readonly { text: string }[] },
>(result: T, secrets: readonly SecretScrubEntry[]): T {
  if (secrets.length === 0) return result;
  return {
    ...result,
    matches: result.matches.map((m) => ({
      ...m,
      text: scrubSecrets(m.text, secrets),
    })),
  };
}

function scrubBrowserTabs<
  Tab extends { url: string; title: string },
>(tabs: readonly Tab[], secrets: readonly SecretScrubEntry[]): Tab[] {
  return tabs.map((tab) => ({
    ...tab,
    url: scrubSecrets(tab.url, secrets),
    title: scrubSecrets(tab.title, secrets),
  }));
}

export function scrubBrowserNavigateResult<
  T extends { url: string; title: string; tabs: readonly { url: string; title: string }[] },
>(result: T, secrets: readonly SecretScrubEntry[]): T {
  if (secrets.length === 0) return result;
  return {
    ...result,
    url: scrubSecrets(result.url, secrets),
    title: scrubSecrets(result.title, secrets),
    tabs: scrubBrowserTabs(result.tabs, secrets),
  };
}

export function scrubBrowserSnapshotResult<
  T extends {
    url: string;
    title: string;
    snapshot: string;
    tabs: readonly { url: string; title: string }[];
  },
>(result: T, secrets: readonly SecretScrubEntry[]): T {
  if (secrets.length === 0) return result;
  return {
    ...result,
    url: scrubSecrets(result.url, secrets),
    title: scrubSecrets(result.title, secrets),
    tabs: scrubBrowserTabs(result.tabs, secrets),
    snapshot: scrubSecrets(result.snapshot, secrets),
  };
}

export function scrubBrowserScreenshotResult<
  T extends { url: string; title: string; base64: string },
>(result: T, secrets: readonly SecretScrubEntry[]): T {
  if (secrets.length === 0) return result;
  // Preserve JPEG base64 untouched; only scrub text metadata fields.
  return {
    ...result,
    url: scrubSecrets(result.url, secrets),
    title: scrubSecrets(result.title, secrets),
  };
}

export function scrubBrowserActResult<T extends { url: string; title: string }>(
  result: T,
  secrets: readonly SecretScrubEntry[],
): T {
  if (secrets.length === 0) return result;
  return {
    ...result,
    url: scrubSecrets(result.url, secrets),
    title: scrubSecrets(result.title, secrets),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isTabList(
  value: unknown,
): value is readonly { url: string; title: string }[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        isRecord(item) &&
        typeof item['url'] === 'string' &&
        typeof item['title'] === 'string',
    )
  );
}

export function scrubMachineToolResult(
  tool: MachineToolName,
  result: unknown,
  secrets: readonly SecretScrubEntry[],
): unknown {
  if (secrets.length === 0 || !isRecord(result)) {
    return result;
  }
  switch (tool) {
    case 'shell':
      if (
        typeof result['stdout'] === 'string' &&
        typeof result['stderr'] === 'string'
      ) {
        return scrubShellResult(
          result as Record<string, unknown> & { stdout: string; stderr: string },
          secrets,
        );
      }
      return result;
    case 'read_file':
      if (typeof result['content'] === 'string') {
        return scrubReadFileResult(
          result as Record<string, unknown> & { content: string },
          secrets,
        );
      }
      return result;
    case 'search_content':
      if (
        Array.isArray(result['matches']) &&
        result['matches'].every(
          (m) => isRecord(m) && typeof m['text'] === 'string',
        )
      ) {
        return scrubSearchContentResult(
          result as Record<string, unknown> & {
            matches: readonly { text: string }[];
          },
          secrets,
        );
      }
      return result;
    case 'browser_navigate':
      if (
        typeof result['url'] === 'string' &&
        typeof result['title'] === 'string' &&
        isTabList(result['tabs'])
      ) {
        return scrubBrowserNavigateResult(
          result as Record<string, unknown> & {
            url: string;
            title: string;
            tabs: readonly { url: string; title: string }[];
          },
          secrets,
        );
      }
      return result;
    case 'browser_snapshot':
      if (
        typeof result['url'] === 'string' &&
        typeof result['title'] === 'string' &&
        typeof result['snapshot'] === 'string' &&
        isTabList(result['tabs'])
      ) {
        return scrubBrowserSnapshotResult(
          result as Record<string, unknown> & {
            url: string;
            title: string;
            snapshot: string;
            tabs: readonly { url: string; title: string }[];
          },
          secrets,
        );
      }
      return result;
    case 'browser_screenshot':
      if (
        typeof result['url'] === 'string' &&
        typeof result['title'] === 'string' &&
        typeof result['base64'] === 'string'
      ) {
        return scrubBrowserScreenshotResult(
          result as Record<string, unknown> & {
            url: string;
            title: string;
            base64: string;
          },
          secrets,
        );
      }
      return result;
    case 'browser_act':
      if (
        typeof result['url'] === 'string' &&
        typeof result['title'] === 'string'
      ) {
        return scrubBrowserActResult(
          result as Record<string, unknown> & { url: string; title: string },
          secrets,
        );
      }
      return result;
    default:
      return result;
  }
}

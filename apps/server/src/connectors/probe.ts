import type {
  ConnectorsTestResult,
  McpConnectorTransport,
  McpDiscoveredTool,
} from '@bots/protocol';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  BotsRepository,
  McpConnectorRecord,
} from '../repositories/types.js';
import { decryptConnectorHeaders } from './crypto.js';
import type { ConnectorOAuthService } from './oauth-service.js';

const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const LAZY_HINT_PROBE_TIMEOUT_MS = 3_000;
const HINT_CACHE_TTL_MS = 10 * 60 * 1_000;
const HINT_CACHE_ERROR_TTL_MS = 60 * 1_000;
const MAX_HINT_CACHE_ENTRIES = 500;
const MAX_REPORTED_TOOLS = 100;

export interface ProbeMcpConnectorInput {
  readonly transport?: McpConnectorTransport;
  readonly autoNegotiate?: boolean;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

function formatProbeError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim().slice(0, 300);
  }
  return 'Failed to connect to MCP server';
}

function isAuthFailureError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? (err as { code?: unknown }).code : undefined;
  if (code === 401 || code === 403) return true;
  if (err instanceof Error) {
    return /\b(401|403)\b|unauthorized|forbidden/i.test(err.message);
  }
  return false;
}

async function probeSingleTransport(
  transportKind: McpConnectorTransport,
  endpoint: URL,
  requestInit: RequestInit | undefined,
  timeoutMs: number,
): Promise<{ ok: true; tools: McpDiscoveredTool[] } | { ok: false; err: unknown }> {
  const client = new Client(
    { name: 'bots-connector-probe', version: '0.1.0' },
    { capabilities: {} },
  );
  const transport =
    transportKind === 'sse'
      ? new SSEClientTransport(endpoint, requestInit ? { requestInit } : undefined)
      : new StreamableHTTPClientTransport(
          endpoint,
          requestInit ? { requestInit } : undefined,
        );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Connection timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const tools = await Promise.race([
      (async (): Promise<McpDiscoveredTool[]> => {
        await client.connect(transport);
        const result = await client.listTools();
        return result.tools.slice(0, MAX_REPORTED_TOOLS).map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          ...(typeof tool.annotations?.readOnlyHint === 'boolean'
            ? { readOnlyHint: tool.annotations.readOnlyHint }
            : {}),
        }));
      })(),
      timeoutPromise,
    ]);
    return { ok: true, tools };
  } catch (err) {
    return { ok: false, err };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    await client.close().catch(() => undefined);
  }
}

/**
 * Performs a real MCP handshake (`initialize` + `tools/list`) against a remote
 * HTTP or SSE MCP server with a bounded timeout and deterministic teardown.
 * When `transport` is omitted (or `autoNegotiate` is true), attempts Streamable
 * HTTP first and automatically falls back to SSE on transport mismatch.
 */
export async function probeMcpConnector(
  input: ProbeMcpConnectorInput,
): Promise<ConnectorsTestResult> {
  const startedAt = Date.now();
  const timeoutMs = input.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const endpoint = new URL(input.url);
  const headers = input.headers ? { ...input.headers } : undefined;
  const hasHeaders = Boolean(headers && Object.keys(headers).length > 0);
  const requestInit = hasHeaders ? { headers } : undefined;

  const shouldNegotiate =
    input.autoNegotiate ?? input.transport === undefined;
  const primary: McpConnectorTransport = input.transport ?? 'http';
  const primaryRes = await probeSingleTransport(
    primary,
    endpoint,
    requestInit,
    timeoutMs,
  );
  if (primaryRes.ok) {
    return {
      ok: true,
      latencyMs: Math.max(0, Date.now() - startedAt),
      tools: primaryRes.tools,
      transport: primary,
    };
  }

  if (shouldNegotiate && !isAuthFailureError(primaryRes.err)) {
    const elapsed = Date.now() - startedAt;
    const remainingMs = Math.max(1_500, timeoutMs - elapsed);
    const fallback: McpConnectorTransport = primary === 'http' ? 'sse' : 'http';
    const fallbackRes = await probeSingleTransport(
      fallback,
      endpoint,
      requestInit,
      remainingMs,
    );
    if (fallbackRes.ok) {
      return {
        ok: true,
        latencyMs: Math.max(0, Date.now() - startedAt),
        tools: fallbackRes.tools,
        transport: fallback,
      };
    }
  }

  return {
    ok: false,
    latencyMs: Math.max(0, Date.now() - startedAt),
    tools: [],
    error: formatProbeError(primaryRes.err),
  };
}

interface CachedToolHints {
  readonly hints: ReadonlyMap<string, boolean>;
  readonly expiresAt: number;
}

const sharedToolHintsCache = new Map<string, CachedToolHints>();
const sharedInFlightProbes = new Map<string, Promise<ReadonlyMap<string, boolean>>>();

function hintCacheKey(connector: { readonly id: string; readonly updatedAt: string }): string {
  return `${connector.id}:${connector.updatedAt}`;
}

function extractHintsMap(tools: readonly McpDiscoveredTool[]): ReadonlyMap<string, boolean> {
  const hints = new Map<string, boolean>();
  for (const tool of tools) {
    if (typeof tool.readOnlyHint === 'boolean') {
      hints.set(tool.name, tool.readOnlyHint);
    }
  }
  return hints;
}

function storeHintsInCache(
  key: string,
  hints: ReadonlyMap<string, boolean>,
  ttlMs: number,
  nowMs: number,
): void {
  sharedToolHintsCache.delete(key);
  sharedToolHintsCache.set(key, { hints, expiresAt: nowMs + ttlMs });
  if (sharedToolHintsCache.size > MAX_HINT_CACHE_ENTRIES) {
    const oldest = sharedToolHintsCache.keys().next().value;
    if (oldest !== undefined) {
      sharedToolHintsCache.delete(oldest);
    }
  }
}

export function recordConnectorToolHints(
  connector: { readonly id: string; readonly updatedAt: string },
  tools: readonly McpDiscoveredTool[],
  now = Date.now,
): void {
  storeHintsInCache(
    hintCacheKey(connector),
    extractHintsMap(tools),
    HINT_CACHE_TTL_MS,
    now(),
  );
}

export function createConnectorToolHintResolver(
  servers: Readonly<Record<string, { readonly headers?: Readonly<Record<string, string>> }>>,
  probeFn: (input: ProbeMcpConnectorInput) => Promise<ConnectorsTestResult> = probeMcpConnector,
  now = Date.now,
): (
  connector: {
    readonly id: string;
    readonly slug: string;
    readonly transport: McpConnectorTransport;
    readonly url: string;
    readonly updatedAt: string;
  },
  bareToolName: string,
) => Promise<boolean | undefined> {
  return async (connector, bareToolName) => {
    const key = hintCacheKey(connector);
    const currentNow = now();
    const cached = sharedToolHintsCache.get(key);
    if (cached && cached.expiresAt > currentNow) {
      return cached.hints.get(bareToolName);
    }
    let pending = sharedInFlightProbes.get(key);
    if (!pending) {
      const headers = servers[connector.slug]?.headers;
      pending = probeFn({
        transport: connector.transport,
        url: connector.url,
        ...(headers ? { headers } : {}),
        timeoutMs: LAZY_HINT_PROBE_TIMEOUT_MS,
      })
        .then((res) => {
          const hints = res.ok ? extractHintsMap(res.tools) : new Map<string, boolean>();
          storeHintsInCache(
            key,
            hints,
            res.ok ? HINT_CACHE_TTL_MS : HINT_CACHE_ERROR_TTL_MS,
            now(),
          );
          return hints;
        })
        .catch(() => {
          const empty = new Map<string, boolean>();
          storeHintsInCache(key, empty, HINT_CACHE_ERROR_TTL_MS, now());
          return empty;
        })
        .finally(() => {
          if (sharedInFlightProbes.get(key) === pending) {
            sharedInFlightProbes.delete(key);
          }
        });
      sharedInFlightProbes.set(key, pending);
    }
    const hints = await pending;
    return hints.get(bareToolName);
  };
}

export interface ProbeSavedConnectorInput {
  readonly record: McpConnectorRecord;
  readonly userId: string;
  readonly repository: BotsRepository;
  readonly connectorEncryptionKey?: Buffer;
  readonly connectorOAuthService?: ConnectorOAuthService;
  readonly oauthFallbackError?: string;
}

export interface ProbeSavedConnectorResult {
  readonly result: ConnectorsTestResult;
  readonly transportUpdated: boolean;
  readonly oauthError: boolean;
}

/**
 * Probes a persisted connector with auto-negotiation, updates its stored
 * transport if a different transport succeeded, and caches discovered tool hints.
 */
export async function probeSavedConnector(
  input: ProbeSavedConnectorInput,
): Promise<ProbeSavedConnectorResult> {
  const { record, userId, repository } = input;
  let headers: Record<string, string> = {};
  if (record.authType === 'oauth2' && input.connectorOAuthService) {
    try {
      headers = await input.connectorOAuthService.resolveConnectorHeaders(record);
    } catch (err) {
      return {
        result: {
          ok: false,
          latencyMs: 0,
          tools: [],
          error:
            err instanceof Error
              ? err.message
              : (input.oauthFallbackError ??
                'OAuth authorization is invalid or expired.'),
        },
        transportUpdated: false,
        oauthError: true,
      };
    }
  } else if (record.encryptedHeaders && input.connectorEncryptionKey) {
    headers = decryptConnectorHeaders(
      record.encryptedHeaders,
      input.connectorEncryptionKey,
    );
  }

  const result = await probeMcpConnector({
    transport: record.transport,
    autoNegotiate: true,
    url: record.url,
    headers,
  });

  let transportUpdated = false;
  if (result.ok) {
    if (result.transport && result.transport !== record.transport) {
      const updated = await repository.updateConnector(record.id, userId, {
        transport: result.transport,
      });
      if (updated) {
        recordConnectorToolHints(updated, result.tools);
        transportUpdated = true;
      }
    } else {
      recordConnectorToolHints(record, result.tools);
    }
  }

  return { result, transportUpdated, oauthError: false };
}

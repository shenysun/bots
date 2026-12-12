import type {
  ConnectorsTestResult,
  McpConnectorTransport,
  McpDiscoveredTool,
} from '@bots/protocol';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const MAX_REPORTED_TOOLS = 100;

export interface ProbeMcpConnectorInput {
  readonly transport: McpConnectorTransport;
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

/**
 * Performs a real MCP handshake (`initialize` + `tools/list`) against a remote
 * HTTP or SSE MCP server with a bounded timeout and deterministic teardown.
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

  const client = new Client(
    { name: 'bots-connector-probe', version: '0.1.0' },
    { capabilities: {} },
  );
  const transport =
    input.transport === 'sse'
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
        }));
      })(),
      timeoutPromise,
    ]);
    return {
      ok: true,
      latencyMs: Math.max(0, Date.now() - startedAt),
      tools,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      tools: [],
      error: formatProbeError(err),
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    await client.close().catch(() => undefined);
  }
}

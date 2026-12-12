import type { McpConnectorTransport } from '@bots/protocol';

export interface ParsedMcpConnectorEntry {
  readonly name: string;
  readonly slug: string;
  readonly transport: McpConnectorTransport;
  readonly url: string;
  readonly headers?: Record<string, string>;
}

export type ParseMcpJsonResult =
  | { readonly ok: true; readonly entries: ParsedMcpConnectorEntry[] }
  | { readonly ok: false; readonly error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 48);
  return cleaned || 'connector';
}

function normalizeTransport(
  rawType: unknown,
  url: string,
): McpConnectorTransport {
  if (typeof rawType === 'string') {
    const lower = rawType.trim().toLowerCase();
    if (lower === 'sse') return 'sse';
    if (
      lower === 'http' ||
      lower === 'streamable-http' ||
      lower === 'streamablehttp' ||
      lower === 'streamable_http'
    ) {
      return 'http';
    }
  }
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith('/sse')) return 'sse';
  } catch {
    // Keep default http; server validates URL format.
  }
  return 'http';
}

function parseHeaders(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    const k = key.trim();
    if (k && typeof val === 'string' && val.trim().length > 0) {
      result[k] = val.trim();
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseSingleEntry(
  fallbackName: string,
  obj: Record<string, unknown>,
): { entry?: ParsedMcpConnectorEntry; error?: string } {
  const rawUrl =
    typeof obj.url === 'string'
      ? obj.url.trim()
      : typeof obj.serverUrl === 'string'
        ? obj.serverUrl.trim()
        : '';

  if (!rawUrl) {
    if (typeof obj.command === 'string') {
      return {
        error: `「${fallbackName}」是本地 stdio（command）类型，当前仅支持远程 HTTP/SSE URL 连接器。`,
      };
    }
    return { error: `「${fallbackName}」缺少必填字段 url。` };
  }

  const name =
    typeof obj.name === 'string' && obj.name.trim()
      ? obj.name.trim()
      : fallbackName;
  const headers = parseHeaders(obj.headers);
  return {
    entry: {
      name,
      slug: normalizeSlug(fallbackName || name),
      transport: normalizeTransport(obj.type ?? obj.transport, rawUrl),
      url: rawUrl,
      ...(headers ? { headers } : {}),
    },
  };
}

/**
 * Parses standard `mcp.json` formats (`{ mcpServers: { ... } }`,
 * `{ servers: { ... } }`, a bare `{ name: { url, headers } }` map,
 * or a single `{ name?, url, headers }` object) into connector entries.
 */
export function parseMcpJson(rawText: string): ParseMcpJsonResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: '请粘贴 mcp.json 内容' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'JSON 格式有误，请检查引号与逗号' };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'mcp.json 根节点必须是 JSON 对象' };
  }

  // Case 1: Single server object `{ url: "...", ... }`
  if (typeof parsed.url === 'string' || typeof parsed.serverUrl === 'string') {
    const fallback =
      typeof parsed.name === 'string' && parsed.name.trim()
        ? parsed.name.trim()
        : 'custom-mcp';
    const single = parseSingleEntry(fallback, parsed);
    if (single.error || !single.entry) {
      return { ok: false, error: single.error ?? '无效的 MCP 配置' };
    }
    return { ok: true, entries: [single.entry] };
  }

  // Case 2: `{ mcpServers: { ... } }` or `{ servers: { ... } }` or bare map
  const serverMap = isPlainObject(parsed.mcpServers)
    ? parsed.mcpServers
    : isPlainObject(parsed.servers)
      ? parsed.servers
      : parsed;

  const entries: ParsedMcpConnectorEntry[] = [];
  for (const [key, val] of Object.entries(serverMap)) {
    if (!isPlainObject(val)) continue;
    const single = parseSingleEntry(key, val);
    if (single.error) {
      return { ok: false, error: single.error };
    }
    if (single.entry) {
      entries.push(single.entry);
    }
  }

  if (entries.length === 0) {
    return {
      ok: false,
      error: '未找到可用的远程 MCP 配置（需要包含 mcpServers 或 url 字段）',
    };
  }

  return { ok: true, entries };
}

import { isIP } from 'node:net';
import { RESERVED_MCP_SERVER_SLUGS } from '@bots/protocol';

const RESERVED_SLUGS: ReadonlySet<string> = new Set(RESERVED_MCP_SERVER_SLUGS);

export function isReservedMcpServerSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug.trim().toLowerCase());
}

const READ_ONLY_TOOL_PREFIXES = [
  'get_',
  'list_',
  'read_',
  'search_',
  'fetch_',
  'query_',
  'find_',
  'describe_',
  'inspect_',
  'check_',
];

export class ConnectorValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectorValidationError';
  }
}

function isPrivateOrLoopbackIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }
  const ipVersion = isIP(lower);
  if (ipVersion === 4) {
    return isPrivateOrLoopbackIpv4(lower);
  }
  if (ipVersion === 6) {
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('fe80:')) return true;
    if (lower.startsWith('::ffff:')) {
      const mapped = lower.slice('::ffff:'.length);
      if (isIP(mapped) === 4) {
        return isPrivateOrLoopbackIpv4(mapped);
      }
      // Node's URL parser normalizes IPv4-mapped IPv6 to hex (e.g. ::ffff:7f00:1).
      const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
      if (hexMatch) {
        const hi = Number.parseInt(hexMatch[1]!, 16);
        const lo = Number.parseInt(hexMatch[2]!, 16);
        return isPrivateOrLoopbackIpv4(
          `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`,
        );
      }
    }
  }
  return false;
}

/**
 * Validates and normalizes a remote MCP connector URL.
 * Production requires HTTPS and blocks loopback/private network targets.
 */
export function validateConnectorUrl(
  rawUrl: string,
  allowInsecureLocalhost = false,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ConnectorValidationError('Invalid connector URL');
  }

  if (parsed.username || parsed.password) {
    throw new ConnectorValidationError(
      'Connector URL must not embed credentials; use headers instead',
    );
  }

  const isLocalhost = isPrivateOrLoopbackHost(parsed.hostname);
  if (parsed.protocol === 'https:') {
    if (isLocalhost && !allowInsecureLocalhost) {
      throw new ConnectorValidationError(
        'Private or loopback connector URLs are not allowed',
      );
    }
    return parsed.toString();
  }

  if (parsed.protocol === 'http:' && allowInsecureLocalhost && isLocalhost) {
    return parsed.toString();
  }

  throw new ConnectorValidationError(
    allowInsecureLocalhost
      ? 'Connector URL must use https:// (or http://localhost in development)'
      : 'Connector URL must use https://',
  );
}

/**
 * Derives and validates a safe MCP server slug for `mcp__<slug>__*` naming.
 */
export function deriveConnectorSlug(
  name: string,
  explicitSlug?: string,
): string {
  const base = (explicitSlug ?? name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 48);

  const slug = base.length > 0 ? base : 'connector';
  if (isReservedMcpServerSlug(slug)) {
    throw new ConnectorValidationError(
      `Connector slug "${slug}" is reserved for built-in tools`,
    );
  }
  return slug;
}

/**
 * Extracts the bare tool name from `mcp__<slug>__<tool>` and checks whether
 * it matches common read-only prefixes.
 */
export function isReadOnlyMcpTool(qualifiedToolName: string): boolean {
  const match = /^mcp__[^_]+(?:_[^_]+)*__(.+)$/.exec(qualifiedToolName);
  const bare = (match ? match[1]! : qualifiedToolName).toLowerCase();
  return READ_ONLY_TOOL_PREFIXES.some((prefix) => bare.startsWith(prefix));
}

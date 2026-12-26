export type EgressPolicy = 'cloud_sandbox' | 'desktop_metadata_only';

export type EgressCheckResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

export const DEFAULT_SANDBOX_DENY_OUT_CIDRS: readonly string[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
];

export const DESKTOP_METADATA_BLOCKED_HOSTNAMES: readonly string[] = [
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
];

interface ParsedIpv4Cidr {
  readonly cidr: string;
  readonly network: number;
  readonly mask: number;
}

interface ParsedIpv6Cidr {
  readonly cidr: string;
  readonly prefix: bigint;
  readonly shift: bigint;
}

const IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const IPV6_GROUP_RE = /^[0-9a-f]{1,4}$/;
const NAT64_WELL_KNOWN_PREFIX = (0x0064n << 80n) | (0xff9bn << 64n);

function normalizeHostOrIp(raw: string): string {
  let value = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1).replace(/\.+$/, '');
  }
  return value;
}

function parseIpv4ToUint32(raw: string): number | null {
  const parts = raw.split('.');
  if (parts.length !== 4) {
    return null;
  }
  let result = 0;
  for (const part of parts) {
    if (!IPV4_OCTET_RE.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (octet < 0 || octet > 255) {
      return null;
    }
    result = ((result << 8) | octet) >>> 0;
  }
  return result;
}

function parseIpv6ToBigInt(raw: string): bigint | null {
  let addr = raw;
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) {
    if (zoneIdx === 0 || zoneIdx === addr.length - 1) {
      return null;
    }
    addr = addr.slice(0, zoneIdx);
  }
  if (!addr.includes(':')) {
    return null;
  }

  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    if (lastColon === -1) {
      return null;
    }
    const embeddedV4 = parseIpv4ToUint32(addr.slice(lastColon + 1));
    if (embeddedV4 === null) {
      return null;
    }
    const hi = ((embeddedV4 >>> 16) & 0xffff).toString(16);
    const lo = (embeddedV4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  let groups: string[];
  if (doubleColonParts.length === 1) {
    groups = addr.split(':');
    if (groups.length !== 8) {
      return null;
    }
  } else {
    const leftRaw = doubleColonParts[0] ?? '';
    const rightRaw = doubleColonParts[1] ?? '';
    const left = leftRaw === '' ? [] : leftRaw.split(':');
    const right = rightRaw === '' ? [] : rightRaw.split(':');
    const missing = 8 - left.length - right.length;
    if (missing <= 0) {
      return null;
    }
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  }

  let value = 0n;
  for (const group of groups) {
    if (!IPV6_GROUP_RE.test(group)) {
      return null;
    }
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function parseIpv4Cidr(cidr: string): ParsedIpv4Cidr {
  const [ipStr, prefixStr] = cidr.split('/');
  const ip = ipStr !== undefined ? parseIpv4ToUint32(ipStr) : null;
  const prefixLen = Number(prefixStr);
  if (
    ip === null ||
    !Number.isInteger(prefixLen) ||
    prefixLen < 0 ||
    prefixLen > 32
  ) {
    throw new Error(`Invalid IPv4 CIDR: ${cidr}`);
  }
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return { cidr, network: (ip & mask) >>> 0, mask };
}

function parseIpv6Cidr(cidr: string): ParsedIpv6Cidr {
  const [ipStr, prefixStr] = cidr.split('/');
  const ip = ipStr !== undefined ? parseIpv6ToBigInt(ipStr) : null;
  const prefixLen = Number(prefixStr);
  if (
    ip === null ||
    !Number.isInteger(prefixLen) ||
    prefixLen < 0 ||
    prefixLen > 128
  ) {
    throw new Error(`Invalid IPv6 CIDR: ${cidr}`);
  }
  const shift = 128n - BigInt(prefixLen);
  return { cidr, prefix: ip >> shift, shift };
}

const CLOUD_SANDBOX_IPV4_CIDRS: readonly ParsedIpv4Cidr[] =
  DEFAULT_SANDBOX_DENY_OUT_CIDRS.map(parseIpv4Cidr);

const DESKTOP_METADATA_IPV4_CIDRS: readonly ParsedIpv4Cidr[] = [
  '169.254.0.0/16',
  '100.100.100.200/32',
].map(parseIpv4Cidr);

const CLOUD_SANDBOX_IPV6_CIDRS: readonly ParsedIpv6Cidr[] = [
  '::/128',
  '::1/128',
  '::/96',
  '64:ff9b:1::/48',
  '100::/64',
  '2001::/32',
  '2001:db8::/32',
  '2002::/16',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
].map(parseIpv6Cidr);

const DESKTOP_METADATA_IPV6_CIDRS: readonly ParsedIpv6Cidr[] = [
  'fe80::/10',
  'fd00:ec2::254/128',
].map(parseIpv6Cidr);

function classifyIpv4Uint32(
  ip: number,
  policy: EgressPolicy,
  displayTarget: string,
): EgressCheckResult {
  const cidrs =
    policy === 'cloud_sandbox'
      ? CLOUD_SANDBOX_IPV4_CIDRS
      : DESKTOP_METADATA_IPV4_CIDRS;
  for (const range of cidrs) {
    if (((ip & range.mask) >>> 0) === range.network) {
      return {
        allowed: false,
        reason: `Network egress to "${displayTarget}" is blocked by ${policy} policy (matched ${range.cidr}).`,
      };
    }
  }
  return { allowed: true };
}

function classifyIpv6BigInt(
  ip: bigint,
  policy: EgressPolicy,
  displayTarget: string,
): EgressCheckResult {
  // Evaluate embedded IPv4 for IPv4-mapped (::ffff:0:0/96) and well-known NAT64 (64:ff9b::/96)
  const upper96 = ip >> 32n;
  if (upper96 === 0xffffn || upper96 === NAT64_WELL_KNOWN_PREFIX) {
    const embeddedV4 = Number(ip & 0xffffffffn);
    return classifyIpv4Uint32(embeddedV4, policy, displayTarget);
  }

  if (policy === 'desktop_metadata_only') {
    // 6to4 (2002::/16) embeds IPv4 in bits 16..47
    if ((ip >> 112n) === 0x2002n) {
      const embeddedV4 = Number((ip >> 80n) & 0xffffffffn);
      const embeddedCheck = classifyIpv4Uint32(embeddedV4, policy, displayTarget);
      if (!embeddedCheck.allowed) {
        return embeddedCheck;
      }
    }
    for (const range of DESKTOP_METADATA_IPV6_CIDRS) {
      if ((ip >> range.shift) === range.prefix) {
        return {
          allowed: false,
          reason: `Network egress to "${displayTarget}" is blocked by ${policy} policy (matched ${range.cidr}).`,
        };
      }
    }
    return { allowed: true };
  }

  for (const range of CLOUD_SANDBOX_IPV6_CIDRS) {
    if ((ip >> range.shift) === range.prefix) {
      return {
        allowed: false,
        reason: `Network egress to "${displayTarget}" is blocked by ${policy} policy (matched ${range.cidr}).`,
      };
    }
  }
  return { allowed: true };
}

export function classifyEgressIp(
  ip: string,
  policy: EgressPolicy,
): EgressCheckResult {
  const normalized = normalizeHostOrIp(ip);
  if (normalized.length === 0) {
    return {
      allowed: false,
      reason: `Network egress blocked by ${policy} policy: empty IP address.`,
    };
  }
  const v4 = parseIpv4ToUint32(normalized);
  if (v4 !== null) {
    return classifyIpv4Uint32(v4, policy, normalized);
  }
  const v6 = parseIpv6ToBigInt(normalized);
  if (v6 !== null) {
    return classifyIpv6BigInt(v6, policy, normalized);
  }
  return {
    allowed: false,
    reason: `Network egress to "${normalized}" is blocked by ${policy} policy: invalid IP address.`,
  };
}

function matchesBlockedHostname(host: string, blocked: string): boolean {
  return host === blocked || host.endsWith(`.${blocked}`);
}

export function classifyEgressHostname(
  hostname: string,
  policy: EgressPolicy,
): EgressCheckResult {
  const normalized = normalizeHostOrIp(hostname);
  if (normalized.length === 0) {
    return {
      allowed: false,
      reason: `Network egress blocked by ${policy} policy: empty hostname.`,
    };
  }

  const v4 = parseIpv4ToUint32(normalized);
  if (v4 !== null) {
    return classifyIpv4Uint32(v4, policy, normalized);
  }
  const v6 = parseIpv6ToBigInt(normalized);
  if (v6 !== null) {
    return classifyIpv6BigInt(v6, policy, normalized);
  }

  for (const blocked of DESKTOP_METADATA_BLOCKED_HOSTNAMES) {
    if (matchesBlockedHostname(normalized, blocked)) {
      return {
        allowed: false,
        reason: `Network egress to metadata host "${normalized}" is blocked by ${policy} policy.`,
      };
    }
  }

  if (policy === 'cloud_sandbox') {
    if (
      normalized === 'localhost' ||
      normalized.endsWith('.localhost') ||
      normalized.endsWith('.local') ||
      normalized.endsWith('.internal')
    ) {
      return {
        allowed: false,
        reason: `Network egress to internal host "${normalized}" is blocked by ${policy} policy.`,
      };
    }
  }

  return { allowed: true };
}

export function checkBrowserEgressUrl(
  rawUrl: string,
  policy: EgressPolicy,
): EgressCheckResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      allowed: false,
      reason: 'Browser navigation URL must be a valid http: or https: URL.',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      reason: `Disallowed URL scheme "${parsed.protocol}". Only http: and https: URLs are permitted.`,
    };
  }
  return classifyEgressHostname(parsed.hostname, policy);
}

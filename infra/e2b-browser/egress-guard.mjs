import { lookup as defaultDnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { assertHttpUrl, BrowserDaemonError } from './browser-helpers.mjs';

export const EGRESS_BLOCKED_HEADER = 'X-Bots-Egress-Blocked';

export const DEFAULT_SANDBOX_DENY_OUT_CIDRS = Object.freeze([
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
]);

export const DESKTOP_METADATA_BLOCKED_HOSTNAMES = Object.freeze([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

const VALID_POLICIES = new Set(['cloud_sandbox', 'desktop_metadata_only']);
const IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const IPV6_GROUP_RE = /^[0-9a-f]{1,4}$/;
const NAT64_WELL_KNOWN_PREFIX = (0x0064n << 80n) | (0xff9bn << 64n);

function assertValidPolicy(policy) {
  if (!VALID_POLICIES.has(policy)) {
    throw new Error(`Unsupported egress policy "${String(policy)}".`);
  }
}

function normalizeHostOrIp(raw) {
  let value = String(raw ?? '').trim().toLowerCase().replace(/\.+$/, '');
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1).replace(/\.+$/, '');
  }
  return value;
}

function parseIpv4ToUint32(raw) {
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

function parseIpv6ToBigInt(raw) {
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

  let groups;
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
    groups = [...left, ...Array(missing).fill('0'), ...right];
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

function parseIpv4Cidr(cidr) {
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

function parseIpv6Cidr(cidr) {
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

const CLOUD_SANDBOX_IPV4_CIDRS = DEFAULT_SANDBOX_DENY_OUT_CIDRS.map(parseIpv4Cidr);

const DESKTOP_METADATA_IPV4_CIDRS = [
  '169.254.0.0/16',
  '100.100.100.200/32',
].map(parseIpv4Cidr);

const CLOUD_SANDBOX_IPV6_CIDRS = [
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

const DESKTOP_METADATA_IPV6_CIDRS = [
  'fe80::/10',
  'fd00:ec2::254/128',
].map(parseIpv6Cidr);

function classifyIpv4Uint32(ip, policy, displayTarget) {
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

function classifyIpv6BigInt(ip, policy, displayTarget) {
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

export function classifyEgressIp(ip, policy = 'cloud_sandbox') {
  assertValidPolicy(policy);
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

function matchesBlockedHostname(host, blocked) {
  return host === blocked || host.endsWith(`.${blocked}`);
}

export function classifyEgressHostname(hostname, policy = 'cloud_sandbox') {
  assertValidPolicy(policy);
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

export function checkBrowserEgressUrl(rawUrl, policy = 'cloud_sandbox') {
  assertValidPolicy(policy);
  let parsed;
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

function normalizeLookupRecords(raw) {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const normalized = [];
  for (const item of list) {
    if (typeof item === 'string' && item.trim().length > 0) {
      const addr = item.trim();
      const family = parseIpv4ToUint32(addr) !== null ? 4 : 6;
      normalized.push({ address: addr, family });
    } else if (
      item &&
      typeof item === 'object' &&
      typeof item.address === 'string' &&
      item.address.trim().length > 0
    ) {
      const addr = item.address.trim();
      const family =
        item.family === 4 || item.family === 6
          ? item.family
          : parseIpv4ToUint32(addr) !== null
            ? 4
            : 6;
      normalized.push({ address: addr, family });
    }
  }
  return normalized;
}

async function resolveAndValidateHost(
  rawHost,
  { lookup = defaultDnsLookup, policy = 'cloud_sandbox' } = {},
) {
  assertValidPolicy(policy);
  const host = normalizeHostOrIp(rawHost);
  const hostCheck = classifyEgressHostname(host, policy);
  if (!hostCheck.allowed) {
    return { allowed: false, host, reason: hostCheck.reason, dnsError: null };
  }

  const v4 = parseIpv4ToUint32(host);
  if (v4 !== null) {
    return {
      allowed: true,
      host,
      addresses: [{ address: host, family: 4 }],
      dnsError: null,
    };
  }
  const v6 = parseIpv6ToBigInt(host);
  if (v6 !== null) {
    return {
      allowed: true,
      host,
      addresses: [{ address: host, family: 6 }],
      dnsError: null,
    };
  }

  let records;
  try {
    const raw = await lookup(host, { all: true, verbatim: true });
    records = normalizeLookupRecords(raw);
  } catch (err) {
    return {
      allowed: false,
      host,
      reason: `DNS lookup failed for "${host}": ${err instanceof Error ? err.message : String(err)}`,
      dnsError: err instanceof Error ? err : new Error(String(err)),
    };
  }

  if (records.length === 0) {
    return {
      allowed: false,
      host,
      reason: `DNS lookup returned no addresses for "${host}".`,
      dnsError: new Error(`ENOTFOUND ${host}`),
    };
  }

  for (const record of records) {
    const ipCheck = classifyEgressIp(record.address, policy);
    if (!ipCheck.allowed) {
      return {
        allowed: false,
        host,
        reason: `Network egress to "${host}" resolved to blocked IP "${record.address}" (${ipCheck.reason})`,
        dnsError: null,
      };
    }
  }

  return { allowed: true, host, addresses: records, dnsError: null };
}

export async function assertSafeNavigationUrl(rawUrl, options = {}) {
  const { lookup = defaultDnsLookup, policy = 'cloud_sandbox' } = options;
  assertValidPolicy(policy);
  assertHttpUrl(rawUrl);
  const parsed = new URL(rawUrl);
  const resolution = await resolveAndValidateHost(parsed.hostname, {
    lookup,
    policy,
  });
  if (!resolution.allowed && !resolution.dnsError) {
    throw new BrowserDaemonError('NETWORK_BLOCKED', resolution.reason);
  }
}

const MAX_RECENT_BLOCKS = 64;
const RECENT_BLOCK_TTL_MS = 30_000;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const PROXY_ONLY_HEADERS = new Set([
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
]);

function parseConnectAuthority(rawAuthority) {
  if (
    typeof rawAuthority !== 'string' ||
    rawAuthority.length === 0 ||
    /[\s/@?#]/.test(rawAuthority)
  ) {
    return null;
  }

  let hostPart;
  let port = 443;

  if (rawAuthority.startsWith('[')) {
    const closeIdx = rawAuthority.indexOf(']');
    if (closeIdx === -1) {
      return null;
    }
    hostPart = rawAuthority.slice(0, closeIdx + 1);
    const rest = rawAuthority.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) {
        return null;
      }
      const portStr = rest.slice(1);
      if (!/^\d+$/.test(portStr)) {
        return null;
      }
      port = Number(portStr);
    }
  } else {
    const colonIdx = rawAuthority.lastIndexOf(':');
    if (colonIdx !== -1) {
      if (rawAuthority.indexOf(':') !== colonIdx) {
        return null;
      }
      hostPart = rawAuthority.slice(0, colonIdx);
      const portStr = rawAuthority.slice(colonIdx + 1);
      if (!/^\d+$/.test(portStr)) {
        return null;
      }
      port = Number(portStr);
    } else {
      hostPart = rawAuthority;
    }
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535 || !hostPart) {
    return null;
  }

  try {
    const parsed = new URL(`http://${hostPart}`);
    if (
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.hostname.length === 0
    ) {
      return null;
    }
    return { hostname: parsed.hostname, port };
  } catch {
    return null;
  }
}

function parseProxyTargetUrl(req, allowWebSocketSchemes = false) {
  const rawUrl = typeof req.url === 'string' ? req.url : '';
  let parsed;
  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl)) {
      parsed = new URL(rawUrl);
    } else if (typeof req.headers.host === 'string' && req.headers.host.length > 0) {
      const pathPart = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
      parsed = new URL(pathPart, `http://${req.headers.host}`);
    } else {
      return { error: 'Proxy request is missing target URL and Host header.' };
    }
  } catch {
    return { error: 'Proxy request target URL is malformed.' };
  }

  const allowedProtocols = allowWebSocketSchemes
    ? new Set(['http:', 'https:', 'ws:', 'wss:'])
    : new Set(['http:', 'https:']);

  if (!allowedProtocols.has(parsed.protocol)) {
    return {
      blocked: true,
      host: normalizeHostOrIp(parsed.hostname),
      target: parsed.href,
      reason: `Disallowed URL scheme "${parsed.protocol}". Only http: and https: URLs are permitted.`,
    };
  }

  return { url: parsed };
}

function resolveTargetPort(parsedUrl) {
  if (parsedUrl.port) {
    return Number(parsedUrl.port);
  }
  return parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'wss:'
    ? 443
    : 80;
}

function stripHopByHopHeaders(rawHeaders) {
  const connectionTokens = new Set();
  const connectionVal = rawHeaders.connection;
  if (typeof connectionVal === 'string') {
    for (const token of connectionVal.split(',')) {
      const trimmed = token.trim().toLowerCase();
      if (trimmed) {
        connectionTokens.add(trimmed);
      }
    }
  }

  const out = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function writeJsonResponse(res, statusCode, code, message, blocked = false) {
  if (res.headersSent || res.destroyed) {
    return;
  }
  res.writeHead(statusCode, {
    ...(blocked ? { [EGRESS_BLOCKED_HEADER]: '1', 'Cache-Control': 'no-store' } : {}),
    'Content-Type': 'application/json; charset=utf-8',
    Connection: 'close',
  });
  res.end(JSON.stringify({ error: { code, message } }));
}

function writeRawHttpResponse(
  socket,
  statusCode,
  statusText,
  { blocked = false, contentType = 'text/plain; charset=utf-8', body = '' } = {},
) {
  if (socket.destroyed || !socket.writable) {
    return;
  }
  const bodyBuf = Buffer.from(body, 'utf8');
  const lines = [`HTTP/1.1 ${statusCode} ${statusText}`];
  if (blocked) {
    lines.push(`${EGRESS_BLOCKED_HEADER}: 1`);
  }
  lines.push(`Content-Type: ${contentType}`);
  lines.push(`Content-Length: ${bodyBuf.byteLength}`);
  lines.push('Cache-Control: no-store');
  lines.push('Connection: close');
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  if (bodyBuf.byteLength > 0) {
    socket.write(bodyBuf);
  }
  socket.end();
}

function extractHintHost(hint) {
  const trimmed = String(hint ?? '').trim();
  if (!trimmed) return '';
  try {
    return normalizeHostOrIp(new URL(trimmed).hostname);
  } catch {
    try {
      return normalizeHostOrIp(new URL(`http://${trimmed}`).hostname);
    } catch {
      return normalizeHostOrIp(trimmed);
    }
  }
}

function wireBidirectionalTunnel(clientSocket, upstreamSocket) {
  const cleanup = () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
  };
  clientSocket.on('error', cleanup);
  upstreamSocket.on('error', cleanup);
  clientSocket.on('close', () => {
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
  });
  upstreamSocket.on('close', () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
  });
  clientSocket.pipe(upstreamSocket);
  upstreamSocket.pipe(clientSocket);
}

function attachUpstreamTunnel(clientSocket, upstreamSocket, errorBody, onConnected) {
  let connected = false;
  const onPreConnectError = () => {
    if (!connected) {
      writeRawHttpResponse(clientSocket, 502, 'Bad Gateway', { body: errorBody });
    }
  };
  const onClientEarlyClose = () => {
    if (!connected && !upstreamSocket.destroyed) {
      upstreamSocket.destroy();
    }
  };

  upstreamSocket.once('error', onPreConnectError);
  clientSocket.once('close', onClientEarlyClose);

  upstreamSocket.once('connect', () => {
    connected = true;
    upstreamSocket.off('error', onPreConnectError);
    clientSocket.off('close', onClientEarlyClose);
    if (clientSocket.destroyed) {
      upstreamSocket.destroy();
      return;
    }
    onConnected();
    wireBidirectionalTunnel(clientSocket, upstreamSocket);
  });
}

export async function createEgressGuardProxy(options = {}) {
  const lookup = options.lookup ?? defaultDnsLookup;
  const dial = options.dial ?? ((dialOpts) => net.connect(dialOpts));
  const policy = options.policy ?? 'cloud_sandbox';
  assertValidPolicy(policy);

  /** @type {Array<{ seq: number; host: string; target: string; method: string; reason: string; timestampMs: number }>} */
  const recentBlocks = [];
  let blockSeq = 0;
  /** @type {Set<net.Socket>} */
  const activeSockets = new Set();
  let closePromise = null;

  function trackSocket(socket) {
    activeSockets.add(socket);
    socket.on('close', () => {
      activeSockets.delete(socket);
    });
    return socket;
  }

  function createUpstreamConnection({ ip, port, hostname, isHttps }) {
    const rawSocket = trackSocket(dial({ host: ip, port }));
    if (!isHttps) {
      return rawSocket;
    }
    const normalizedHost = normalizeHostOrIp(hostname);
    const isIpLiteral = net.isIP(normalizedHost) !== 0;
    const tlsSocket = trackSocket(
      tls.connect({
        socket: rawSocket,
        ...(isIpLiteral
          ? { host: normalizedHost }
          : { servername: normalizedHost }),
      }),
    );
    rawSocket.on('error', (err) => {
      if (!tlsSocket.destroyed) {
        tlsSocket.destroy(err);
      }
    });
    rawSocket.on('close', () => {
      if (!tlsSocket.destroyed) {
        tlsSocket.destroy();
      }
    });
    tlsSocket.on('close', () => {
      if (!rawSocket.destroyed) {
        rawSocket.destroy();
      }
    });
    return tlsSocket;
  }

  function pruneRecentBlocks(now = Date.now()) {
    while (
      recentBlocks.length > 0 &&
      now - recentBlocks[0].timestampMs > RECENT_BLOCK_TTL_MS
    ) {
      recentBlocks.shift();
    }
  }

  function getBlockSeq() {
    return blockSeq;
  }

  function recordBlock({ host, target, method, reason }) {
    blockSeq += 1;
    const now = Date.now();
    pruneRecentBlocks(now);
    recentBlocks.push({
      seq: blockSeq,
      host,
      target,
      method,
      reason,
      timestampMs: now,
    });
    while (recentBlocks.length > MAX_RECENT_BLOCKS) {
      recentBlocks.shift();
    }
  }

  function consumeRecentBlock(hint, options = {}) {
    pruneRecentBlocks();
    if (recentBlocks.length === 0) {
      return null;
    }
    const sinceSeq =
      typeof options?.sinceSeq === 'number' && Number.isFinite(options.sinceSeq)
        ? options.sinceSeq
        : 0;
    const rawHint = typeof hint === 'string' ? hint.trim() : '';
    if (!rawHint) {
      const latest = recentBlocks[recentBlocks.length - 1];
      if (!latest || latest.seq <= sinceSeq) {
        return null;
      }
      return recentBlocks.pop() ?? null;
    }
    const hintLower = rawHint.toLowerCase();
    const hintHost = extractHintHost(rawHint);
    for (let i = recentBlocks.length - 1; i >= 0; i -= 1) {
      const entry = recentBlocks[i];
      if (entry.seq <= sinceSeq) {
        break;
      }
      if (
        (hintHost && entry.host === hintHost) ||
        entry.target.toLowerCase().includes(hintLower) ||
        (hintHost && entry.reason.toLowerCase().includes(hintHost))
      ) {
        recentBlocks.splice(i, 1);
        return entry;
      }
    }
    return null;
  }

  async function resolveProxyRequestTarget(
    req,
    { allowWebSocketSchemes, method },
  ) {
    const parsed = parseProxyTargetUrl(req, allowWebSocketSchemes);
    if (parsed.error) {
      return {
        ok: false,
        statusCode: 400,
        statusText: 'Bad Request',
        code: 'VALIDATION_ERROR',
        message: parsed.error,
        blocked: false,
      };
    }
    if (parsed.blocked) {
      recordBlock({
        host: parsed.host,
        target: parsed.target,
        method,
        reason: parsed.reason,
      });
      return {
        ok: false,
        statusCode: 403,
        statusText: 'Forbidden',
        code: 'NETWORK_BLOCKED',
        message: parsed.reason,
        blocked: true,
      };
    }

    const targetUrl = parsed.url;
    const resolution = await resolveAndValidateHost(targetUrl.hostname, {
      lookup,
      policy,
    });

    if (!resolution.allowed) {
      if (resolution.dnsError) {
        return {
          ok: false,
          statusCode: 502,
          statusText: 'Bad Gateway',
          code: 'EXECUTION_ERROR',
          message: resolution.reason,
          blocked: false,
        };
      }
      recordBlock({
        host: resolution.host,
        target: targetUrl.href,
        method,
        reason: resolution.reason,
      });
      return {
        ok: false,
        statusCode: 403,
        statusText: 'Forbidden',
        code: 'NETWORK_BLOCKED',
        message: resolution.reason,
        blocked: true,
      };
    }

    return {
      ok: true,
      targetUrl,
      validatedIp: resolution.addresses[0].address,
      port: resolveTargetPort(targetUrl),
    };
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const target = await resolveProxyRequestTarget(req, {
          allowWebSocketSchemes: false,
          method: req.method || 'GET',
        });
        if (!target.ok) {
          writeJsonResponse(
            res,
            target.statusCode,
            target.code,
            target.message,
            target.blocked,
          );
          return;
        }

        if (res.destroyed || req.destroyed) {
          return;
        }

        const { targetUrl, validatedIp, port } = target;
        const isHttps = targetUrl.protocol === 'https:';
        const transport = isHttps ? https : http;
        const forwardedHeaders = {
          ...stripHopByHopHeaders(req.headers),
          host: targetUrl.host,
        };

        const upstreamReq = transport.request(
          {
            method: req.method,
            host: validatedIp,
            port,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: forwardedHeaders,
            // Omit `agent`: Node bypasses globalAgent when createConnection is provided,
            // whereas `agent: false` creates a default Agent that ignores createConnection.
            createConnection: () =>
              createUpstreamConnection({
                ip: validatedIp,
                port,
                hostname: targetUrl.hostname,
                isHttps,
              }),
          },
          (upstreamRes) => {
            if (res.destroyed) {
              upstreamRes.destroy();
              return;
            }
            res.writeHead(
              upstreamRes.statusCode ?? 502,
              stripHopByHopHeaders(upstreamRes.headers),
            );
            upstreamRes.pipe(res);
          },
        );

        upstreamReq.on('error', (err) => {
          if (!res.headersSent && !res.destroyed) {
            writeJsonResponse(
              res,
              502,
              'EXECUTION_ERROR',
              `Upstream request failed: ${err.message}`,
            );
          } else if (!res.destroyed) {
            res.destroy();
          }
        });

        res.on('close', () => {
          if (!res.writableEnded) {
            upstreamReq.destroy();
          }
        });

        if (req.readableEnded) {
          upstreamReq.end();
        } else {
          req.pipe(upstreamReq);
        }
      } catch (err) {
        writeJsonResponse(
          res,
          502,
          'EXECUTION_ERROR',
          err instanceof Error ? err.message : String(err),
        );
      }
    })();
  });

  server.on('connection', (socket) => {
    trackSocket(socket);
  });

  server.on('connect', (req, clientSocket, head) => {
    trackSocket(clientSocket);
    clientSocket.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });

    void (async () => {
      try {
        const rawTarget = typeof req.url === 'string' ? req.url : '';
        const authority = parseConnectAuthority(rawTarget);
        if (!authority) {
          writeRawHttpResponse(clientSocket, 400, 'Bad Request', {
            body: 'Invalid CONNECT authority.',
          });
          return;
        }

        const resolution = await resolveAndValidateHost(authority.hostname, {
          lookup,
          policy,
        });

        if (!resolution.allowed) {
          if (resolution.dnsError) {
            writeRawHttpResponse(clientSocket, 502, 'Bad Gateway', {
              body: resolution.reason,
            });
            return;
          }
          recordBlock({
            host: resolution.host,
            target: rawTarget,
            method: 'CONNECT',
            reason: resolution.reason,
          });
          writeRawHttpResponse(clientSocket, 403, 'Forbidden', {
            blocked: true,
            body: resolution.reason,
          });
          return;
        }

        if (clientSocket.destroyed) {
          return;
        }

        const validatedIp = resolution.addresses[0].address;
        const upstreamSocket = trackSocket(
          dial({ host: validatedIp, port: authority.port }),
        );
        attachUpstreamTunnel(
          clientSocket,
          upstreamSocket,
          'Upstream connection failed.',
          () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head && head.length > 0) {
              upstreamSocket.write(head);
            }
          },
        );
      } catch {
        writeRawHttpResponse(clientSocket, 502, 'Bad Gateway', {
          body: 'Upstream connection failed.',
        });
      }
    })();
  });

  server.on('upgrade', (req, clientSocket, head) => {
    trackSocket(clientSocket);
    clientSocket.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });

    void (async () => {
      try {
        const target = await resolveProxyRequestTarget(req, {
          allowWebSocketSchemes: true,
          method: 'UPGRADE',
        });
        if (!target.ok) {
          writeRawHttpResponse(
            clientSocket,
            target.statusCode,
            target.statusText,
            {
              blocked: target.blocked,
              contentType: 'application/json; charset=utf-8',
              body: JSON.stringify({
                error: { code: target.code, message: target.message },
              }),
            },
          );
          return;
        }

        if (clientSocket.destroyed) {
          return;
        }

        const { targetUrl, validatedIp, port } = target;
        const upstreamSocket = trackSocket(dial({ host: validatedIp, port }));
        attachUpstreamTunnel(
          clientSocket,
          upstreamSocket,
          'Upstream upgrade connection failed.',
          () => {
            const headerLines = [
              `${req.method || 'GET'} ${targetUrl.pathname}${targetUrl.search} HTTP/1.1`,
              `Host: ${targetUrl.host}`,
            ];
            const raw = req.rawHeaders ?? [];
            for (let i = 0; i + 1 < raw.length; i += 2) {
              const name = raw[i];
              const val = raw[i + 1];
              const lower = name.toLowerCase();
              if (lower === 'host' || PROXY_ONLY_HEADERS.has(lower)) {
                continue;
              }
              headerLines.push(`${name}: ${val}`);
            }
            upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
            if (head && head.length > 0) {
              upstreamSocket.write(head);
            }
          },
        );
      } catch {
        writeRawHttpResponse(clientSocket, 502, 'Bad Gateway', {
          body: 'Upstream upgrade connection failed.',
        });
      }
    })();
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Egress guard proxy failed to bind to 127.0.0.1.');
  }
  const port = addr.port;
  const url = `http://127.0.0.1:${port}`;

  async function close() {
    if (closePromise) {
      await closePromise;
      return;
    }
    closePromise = (async () => {
      for (const socket of [...activeSockets]) {
        if (!socket.destroyed) {
          socket.destroy();
        }
      }
      activeSockets.clear();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    })();
    await closePromise;
  }

  return {
    url,
    port,
    getBlockSeq,
    consumeRecentBlock,
    close,
  };
}

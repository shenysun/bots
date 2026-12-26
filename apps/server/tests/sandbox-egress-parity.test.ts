import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkBrowserEgressUrl as protocolCheckBrowserEgressUrl,
  classifyEgressHostname as protocolClassifyEgressHostname,
  classifyEgressIp as protocolClassifyEgressIp,
  DEFAULT_SANDBOX_DENY_OUT_CIDRS as PROTOCOL_DEFAULT_SANDBOX_DENY_OUT_CIDRS,
  DESKTOP_METADATA_BLOCKED_HOSTNAMES as PROTOCOL_DESKTOP_METADATA_BLOCKED_HOSTNAMES,
  type EgressCheckResult,
  type EgressPolicy,
} from '@bots/protocol';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const EGRESS_GUARD_PATH = path.join(
  REPO_ROOT,
  'infra/e2b-browser/egress-guard.mjs',
);

interface EgressGuardModule {
  DEFAULT_SANDBOX_DENY_OUT_CIDRS: readonly string[];
  DESKTOP_METADATA_BLOCKED_HOSTNAMES: readonly string[];
  classifyEgressIp(ip: string, policy?: EgressPolicy): EgressCheckResult;
  classifyEgressHostname(
    hostname: string,
    policy?: EgressPolicy,
  ): EgressCheckResult;
  checkBrowserEgressUrl(
    rawUrl: string,
    policy?: EgressPolicy,
  ): EgressCheckResult;
}

async function loadEgressGuard(): Promise<EgressGuardModule> {
  return (await import(
    pathToFileURL(EGRESS_GUARD_PATH).href
  )) as EgressGuardModule;
}

const POLICIES: readonly EgressPolicy[] = [
  'cloud_sandbox',
  'desktop_metadata_only',
];

const IP_VECTORS: readonly string[] = [
  // Empty / malformed
  '',
  '   ',
  'not-an-ip',
  '256.0.0.1',
  '01.0.0.1',
  '1.2.3',
  '1::2::3',
  '%eth0',
  'fe80::1%',
  // IPv4 blocked ranges & boundary neighbors
  '0.0.0.0',
  '0.255.255.255',
  '1.0.0.1',
  '1.1.1.1',
  '8.8.8.8',
  '9.255.255.255',
  '10.0.0.0',
  '10.0.0.1',
  '10.255.255.255',
  '11.0.0.1',
  '93.184.216.34',
  '100.63.255.255',
  '100.64.0.0',
  '100.64.0.1',
  '100.100.100.200',
  '100.100.100.201',
  '100.127.255.255',
  '100.128.0.1',
  '126.255.255.255',
  '127.0.0.1',
  '127.255.255.254',
  '128.0.0.1',
  '169.253.255.255',
  '169.254.0.1',
  '169.254.169.254',
  '169.254.170.2',
  '169.255.0.1',
  '172.15.255.255',
  '172.16.0.1',
  '172.31.255.254',
  '172.32.0.1',
  '192.0.0.1',
  '192.0.1.1',
  '192.0.2.1',
  '192.167.255.255',
  '192.168.0.1',
  '192.168.1.10',
  '192.169.0.1',
  '198.17.255.255',
  '198.18.0.1',
  '198.19.255.254',
  '198.20.0.1',
  '198.51.100.1',
  '203.0.113.1',
  '223.255.255.255',
  '224.0.0.1',
  '239.255.255.255',
  '240.0.0.1',
  '255.255.255.255',
  // IPv6 unspecified, loopback, IPv4-compatible, IPv4-mapped (dotted & hex)
  '::',
  '::1',
  '[::1]',
  '::127.0.0.1',
  '::93.184.216.34',
  '::ffff:169.254.169.254',
  '::ffff:a9fe:a9fe',
  '0000:0000:0000:0000:0000:ffff:a9fe:a9fe',
  '::FFFF:A9FE:A9FE',
  '[::ffff:169.254.169.254]',
  '[::ffff:a9fe:a9fe]',
  '::ffff:10.0.0.1',
  '::ffff:127.0.0.1',
  '::ffff:100.100.100.200',
  '::ffff:192.168.1.10',
  '::ffff:93.184.216.34',
  '::ffff:5db8:d822',
  // Well-known NAT64 (64:ff9b::/96) & local-use NAT64 (64:ff9b:1::/48)
  '64:ff9b::169.254.169.254',
  '64:ff9b::a9fe:a9fe',
  '0064:ff9b:0000:0000:0000:0000:a9fe:a9fe',
  '64:FF9B::A9FE:A9FE',
  '[64:ff9b::169.254.169.254]',
  '64:ff9b::10.0.0.1',
  '64:ff9b::127.0.0.1',
  '64:ff9b::100.100.100.200',
  '64:ff9b::192.168.1.10',
  '64:ff9b::93.184.216.34',
  '64:ff9b::5db8:d822',
  '64:ff9b::8.8.8.8',
  '64:ff9b:1::1',
  '64:ff9b:1::8.8.8.8',
  // Discard, Teredo, documentation, 6to4, ULA, AWS IPv6 IMDS, link-local, multicast, public
  '100::1',
  '2001::1',
  '2001:db8::1',
  '2001:4860:4860::8888',
  '2002:a9fe:a9fe::1',
  '2002:6464:64c8::1',
  '2002:0808:0808::1',
  '2002:c0a8:0101::1',
  '2606:2800:220:1:248:1893:25c8:1946',
  'fc00::1',
  'fd00::1',
  'fd00:ec2::254',
  'fd00:0ec2:0000:0000:0000:0000:0000:0254',
  '[fd00:ec2::254]',
  'fe80::1',
  'fe80:0000:0000:0000:0000:0000:0000:0001',
  'FE80::1',
  '[fe80::1]',
  'fe80::1%eth0',
  'ff02::1',
];

const HOSTNAME_VECTORS: readonly string[] = [
  '',
  '   ',
  'localhost',
  'LOCALHOST',
  'LOCALHOST.',
  'localhost..',
  'app.localhost',
  'app.localhost.',
  'printer.local',
  'printer.local.',
  'api.internal',
  'service.internal.',
  'metadata.google.internal',
  'METADATA.GOOGLE.INTERNAL.',
  'sub.metadata.google.internal',
  'metadata.goog',
  'metadata.goog.',
  'instance-data',
  'instance-data.',
  'sub.instance-data',
  'not-metadata.goog.example.com',
  'example.com',
  'example.com.',
  '127.0.0.1',
  '127.0.0.1.',
  '169.254.169.254.',
  '192.168.1.10',
  '93.184.216.34',
  '[::1]',
  '[::ffff:169.254.169.254]',
  '[fd00:ec2::254]',
  '[64:ff9b::93.184.216.34]',
];

const URL_VECTORS: readonly string[] = [
  'not-a-url',
  'file:///etc/passwd',
  'javascript:alert(1)',
  'data:text/html,<h1>hi</h1>',
  'ftp://example.com/file',
  'https://example.com/path?q=1',
  'http://example.com.:8080/test',
  'http://169.254.169.254/latest/meta-data/',
  'http://100.100.100.200/latest/meta-data/',
  'http://0x7f000001/',
  'http://2130706433/',
  'http://0177.0.0.1/',
  'http://127.1/',
  'http://localhost:3000/',
  'http://localhost.:3000/',
  'http://app.localhost/admin',
  'http://printer.local/',
  'http://metadata.google.internal/computeMetadata/v1/',
  'http://192.168.1.10:8080/',
  'http://[::1]:3000/',
  'http://[::ffff:169.254.169.254]/',
  'http://[::ffff:a9fe:a9fe]/',
  'http://[::ffff:93.184.216.34]/',
  'http://[64:ff9b::169.254.169.254]/',
  'http://[64:ff9b::93.184.216.34]/',
  'http://[64:ff9b:1::1]/',
  'http://[2002:a9fe:a9fe::1]/',
  'http://[2001::1]/',
  'http://[fd00:ec2::254]/latest/meta-data/',
  'http://[fe80::1]/',
  'https://[2606:2800:220:1:248:1893:25c8:1946]/',
];

describe('sandbox egress-guard.mjs parity with @bots/protocol', () => {
  it('matches canonical CIDR and metadata hostname constants', async () => {
    const guard = await loadEgressGuard();
    expect(guard.DEFAULT_SANDBOX_DENY_OUT_CIDRS).toEqual(
      PROTOCOL_DEFAULT_SANDBOX_DENY_OUT_CIDRS,
    );
    expect(guard.DESKTOP_METADATA_BLOCKED_HOSTNAMES).toEqual(
      PROTOCOL_DESKTOP_METADATA_BLOCKED_HOSTNAMES,
    );
  });

  it('produces identical classifyEgressIp verdicts across the full IPv4/IPv6 matrix', async () => {
    const guard = await loadEgressGuard();
    for (const policy of POLICIES) {
      for (const ip of IP_VECTORS) {
        const expected = protocolClassifyEgressIp(ip, policy);
        const actual = guard.classifyEgressIp(ip, policy);
        expect(
          actual.allowed,
          `classifyEgressIp(${JSON.stringify(ip)}, ${policy}) drifted`,
        ).toBe(expected.allowed);
        if (!actual.allowed) {
          expect(actual.reason.length).toBeGreaterThan(0);
        }
      }
    }
  });

  it('produces identical classifyEgressHostname verdicts across the full hostname matrix', async () => {
    const guard = await loadEgressGuard();
    for (const policy of POLICIES) {
      for (const host of HOSTNAME_VECTORS) {
        const expected = protocolClassifyEgressHostname(host, policy);
        const actual = guard.classifyEgressHostname(host, policy);
        expect(
          actual.allowed,
          `classifyEgressHostname(${JSON.stringify(host)}, ${policy}) drifted`,
        ).toBe(expected.allowed);
        if (!actual.allowed) {
          expect(actual.reason.length).toBeGreaterThan(0);
        }
      }
    }
  });

  it('produces identical checkBrowserEgressUrl verdicts across the full URL matrix', async () => {
    const guard = await loadEgressGuard();
    for (const policy of POLICIES) {
      for (const rawUrl of URL_VECTORS) {
        const expected = protocolCheckBrowserEgressUrl(rawUrl, policy);
        const actual = guard.checkBrowserEgressUrl(rawUrl, policy);
        expect(
          actual.allowed,
          `checkBrowserEgressUrl(${JSON.stringify(rawUrl)}, ${policy}) drifted`,
        ).toBe(expected.allowed);
        if (!actual.allowed) {
          expect(actual.reason.length).toBeGreaterThan(0);
        }
      }
    }
  });

  it('defaults policy to cloud_sandbox when omitted', async () => {
    const guard = await loadEgressGuard();
    expect(guard.classifyEgressIp('127.0.0.1').allowed).toBe(false);
    expect(guard.classifyEgressIp('93.184.216.34').allowed).toBe(true);
    expect(guard.classifyEgressHostname('localhost').allowed).toBe(false);
    expect(guard.checkBrowserEgressUrl('http://192.168.1.1/').allowed).toBe(
      false,
    );
  });
});

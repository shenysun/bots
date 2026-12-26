import { describe, expect, it } from 'vitest';
import {
  checkBrowserEgressUrl,
  classifyEgressHostname,
  classifyEgressIp,
  DEFAULT_SANDBOX_DENY_OUT_CIDRS,
  DESKTOP_METADATA_BLOCKED_HOSTNAMES,
  type EgressPolicy,
} from '../src/index.js';

describe('@bots/protocol egress policy', () => {
  it('exports the canonical default sandbox denyOut CIDRs and desktop metadata hostnames', () => {
    expect(DEFAULT_SANDBOX_DENY_OUT_CIDRS).toEqual([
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

    expect(DESKTOP_METADATA_BLOCKED_HOSTNAMES).toEqual([
      'metadata.google.internal',
      'metadata.goog',
      'instance-data',
    ]);
  });

  it('classifies IPv4 addresses under cloud_sandbox policy', () => {
    const blocked = [
      '0.0.0.0',
      '0.255.255.255',
      '10.0.0.1',
      '10.255.255.255',
      '100.64.0.1',
      '100.100.100.200',
      '100.127.255.254',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.0.1',
      '192.168.1.10',
      '198.18.0.1',
      '198.19.255.254',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '239.255.255.255',
      '240.0.0.1',
      '255.255.255.255',
    ];
    for (const ip of blocked) {
      const res = classifyEgressIp(ip, 'cloud_sandbox');
      expect(res.allowed, `expected ${ip} blocked`).toBe(false);
    }

    const allowed = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '100.63.255.255',
      '100.128.0.1',
      '172.15.255.255',
      '172.32.0.1',
      '192.167.255.255',
      '192.169.0.1',
      '198.17.255.255',
      '198.20.0.1',
    ];
    for (const ip of allowed) {
      const res = classifyEgressIp(ip, 'cloud_sandbox');
      expect(res.allowed, `expected ${ip} allowed`).toBe(true);
    }
  });

  it('classifies IPv6, embedded IPv4, NAT64, 6to4, and Teredo addresses under cloud_sandbox policy', () => {
    const blocked = [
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
      '64:ff9b::169.254.169.254',
      '64:ff9b::a9fe:a9fe',
      '0064:ff9b:0000:0000:0000:0000:a9fe:a9fe',
      '64:FF9B::A9FE:A9FE',
      '[64:ff9b::169.254.169.254]',
      '64:ff9b::10.0.0.1',
      '64:ff9b::127.0.0.1',
      '64:ff9b:1::1',
      '100::1',
      '2001::1',
      '2001:db8::1',
      '2002:a9fe:a9fe::1',
      '2002:0808:0808::1',
      'fc00::1',
      'fd00:ec2::254',
      'fd00:0ec2:0000:0000:0000:0000:0000:0254',
      '[fd00:ec2::254]',
      'fe80::1',
      'fe80:0000:0000:0000:0000:0000:0000:0001',
      'FE80::1',
      'fe80::1%eth0',
      'ff02::1',
    ];
    for (const ip of blocked) {
      const res = classifyEgressIp(ip, 'cloud_sandbox');
      expect(res.allowed, `expected ${ip} blocked`).toBe(false);
    }

    const allowed = [
      '2606:2800:220:1:248:1893:25c8:1946',
      '2001:4860:4860::8888',
      '::ffff:93.184.216.34',
      '::ffff:5db8:d822',
      '64:ff9b::93.184.216.34',
      '64:ff9b::5db8:d822',
      '64:ff9b::8.8.8.8',
    ];
    for (const ip of allowed) {
      const res = classifyEgressIp(ip, 'cloud_sandbox');
      expect(res.allowed, `expected ${ip} allowed`).toBe(true);
    }
  });

  it('enforces desktop_metadata_only IP rules while preserving localhost and RFC 1918 LAN', () => {
    const blocked = [
      '169.254.169.254',
      '169.254.0.1',
      '100.100.100.200',
      'fe80::1',
      '[fe80::1]',
      'fd00:ec2::254',
      '[fd00:ec2::254]',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::ffff:100.100.100.200',
      '64:ff9b::169.254.169.254',
      '64:ff9b::a9fe:a9fe',
      '64:ff9b::100.100.100.200',
      '2002:a9fe:a9fe::1',
      '2002:6464:64c8::1',
    ];
    for (const ip of blocked) {
      const res = classifyEgressIp(ip, 'desktop_metadata_only');
      expect(res.allowed, `expected ${ip} blocked`).toBe(false);
    }

    const allowed = [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.10',
      '100.100.100.201',
      '93.184.216.34',
      '::1',
      'fc00::1',
      'fd00::1',
      '::ffff:127.0.0.1',
      '::ffff:192.168.1.10',
      '64:ff9b::8.8.8.8',
      '64:ff9b::192.168.1.10',
      '2002:0808:0808::1',
      '2002:c0a8:0101::1',
    ];
    for (const ip of allowed) {
      const res = classifyEgressIp(ip, 'desktop_metadata_only');
      expect(res.allowed, `expected ${ip} allowed`).toBe(true);
    }
  });

  it('normalizes brackets, case, and trailing dots in classifyEgressHostname', () => {
    const sandboxBlocked = [
      'localhost',
      'LOCALHOST.',
      'localhost..',
      'app.localhost',
      'app.localhost.',
      'printer.local',
      'printer.local.',
      'api.internal',
      'metadata.google.internal',
      'METADATA.GOOGLE.INTERNAL.',
      'metadata.goog',
      'instance-data',
      '127.0.0.1.',
      '[::1]',
      '[::ffff:169.254.169.254]',
    ];
    for (const host of sandboxBlocked) {
      expect(
        classifyEgressHostname(host, 'cloud_sandbox').allowed,
        `expected ${host} blocked in cloud_sandbox`,
      ).toBe(false);
    }

    expect(classifyEgressHostname('example.com.', 'cloud_sandbox').allowed).toBe(
      true,
    );

    const desktopBlocked = [
      'metadata.google.internal',
      'METADATA.GOOGLE.INTERNAL.',
      'metadata.goog',
      'metadata.goog.',
      'instance-data',
      'instance-data.',
      '169.254.169.254.',
      '[fd00:ec2::254]',
    ];
    for (const host of desktopBlocked) {
      expect(
        classifyEgressHostname(host, 'desktop_metadata_only').allowed,
        `expected ${host} blocked in desktop_metadata_only`,
      ).toBe(false);
    }

    const desktopAllowed = [
      'localhost',
      'localhost.',
      'app.localhost',
      'printer.local',
      'service.internal',
      '127.0.0.1',
      '192.168.1.10',
      '[::1]',
      'example.com',
    ];
    for (const host of desktopAllowed) {
      expect(
        classifyEgressHostname(host, 'desktop_metadata_only').allowed,
        `expected ${host} allowed in desktop_metadata_only`,
      ).toBe(true);
    }
  });

  it('checks browser URLs including WHATWG URL IP normalization vectors', () => {
    const check = (url: string, policy: EgressPolicy) =>
      checkBrowserEgressUrl(url, policy);

    expect(check('https://example.com/path?q=1', 'cloud_sandbox').allowed).toBe(
      true,
    );
    expect(check('http://169.254.169.254/latest/meta-data/', 'cloud_sandbox').allowed).toBe(
      false,
    );
    expect(check('http://0x7f000001/', 'cloud_sandbox').allowed).toBe(false);
    expect(check('http://2130706433/', 'cloud_sandbox').allowed).toBe(false);
    expect(check('http://0177.0.0.1/', 'cloud_sandbox').allowed).toBe(false);
    expect(check('http://localhost.:3000/', 'cloud_sandbox').allowed).toBe(false);
    expect(check('http://[::ffff:169.254.169.254]/', 'cloud_sandbox').allowed).toBe(
      false,
    );
    expect(check('http://[64:ff9b::169.254.169.254]/', 'cloud_sandbox').allowed).toBe(
      false,
    );
    expect(check('http://[64:ff9b::93.184.216.34]/', 'cloud_sandbox').allowed).toBe(
      true,
    );
    expect(check('http://[2002:a9fe:a9fe::1]/', 'cloud_sandbox').allowed).toBe(
      false,
    );
    expect(check('http://[2001::1]/', 'cloud_sandbox').allowed).toBe(false);

    expect(check('http://localhost:3000/', 'desktop_metadata_only').allowed).toBe(
      true,
    );
    expect(check('http://192.168.1.10:8080/', 'desktop_metadata_only').allowed).toBe(
      true,
    );
    expect(check('http://[::ffff:169.254.169.254]/', 'desktop_metadata_only').allowed).toBe(
      false,
    );
    expect(check('http://[2002:a9fe:a9fe::1]/', 'desktop_metadata_only').allowed).toBe(
      false,
    );

    expect(classifyEgressIp('not-an-ip', 'cloud_sandbox').allowed).toBe(false);
    expect(check('not-a-url', 'cloud_sandbox').allowed).toBe(false);
  });
});

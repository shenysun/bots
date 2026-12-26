import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import {
  BrowserController,
  type BrowserLaunchOptions,
  type BrowserLauncherLike,
} from '../../../apps/desktop/src/main/executor/browser-controller.js';
import { DesktopToolError } from '../../../apps/desktop/src/main/executor/types.js';

interface LocalEgressFixture {
  readonly url: string;
  close(): Promise<void>;
}

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Desktop Egress Fixture</title>
</head>
<body>
  <main>
    <h1>Desktop Egress Fixture</h1>
    <button id="probe-btn" type="button">Probe Metadata</button>
    <p id="probe-status">IDLE</p>
    <a href="http://169.254.169.254/latest/meta-data/">Metadata Link</a>
    <a href="/second">Second Page</a>
  </main>
  <script>
    document.getElementById('probe-btn').addEventListener('click', async function () {
      var statusEl = document.getElementById('probe-status');
      try {
        await fetch('http://169.254.169.254/latest/meta-data/');
        statusEl.textContent = 'FETCH_ALLOWED';
      } catch (_err) {
        statusEl.textContent = 'FETCH_BLOCKED';
      }
    });
  </script>
</body>
</html>
`;

const SECOND_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Second Local Page</title>
</head>
<body>
  <main><h1>Second Local Page</h1></main>
</body>
</html>
`;

async function startLocalEgressFixture(): Promise<LocalEgressFixture> {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/second') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(SECOND_HTML);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(INDEX_HTML);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local egress fixture server.');
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

function extractRef(snapshot: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`"${escaped}"[^\\n]*\\[ref=([a-z0-9]+)\\]`).exec(
    snapshot,
  );
  expect(
    match?.[1],
    `Expected ARIA ref for "${label}" in snapshot:\n${snapshot}`,
  ).toBeTruthy();
  return match![1]!;
}

async function expectNetworkBlocked(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
    throw new Error('Expected DesktopToolError(NETWORK_BLOCKED) but succeeded');
  } catch (err) {
    expect(err).toBeInstanceOf(DesktopToolError);
    expect((err as DesktopToolError).code).toBe('NETWORK_BLOCKED');
  }
}

test.describe('Desktop Browser Profile Cloud-Metadata Egress Guard', () => {
  test('blocks cloud metadata targets in real headless Chromium while keeping 127.0.0.1 reachable without setting any proxy option', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'bots-e2e-desktop-egress-'));
    const fixture = await startLocalEgressFixture();
    const launchCalls: BrowserLaunchOptions[] = [];

    const launcher: BrowserLauncherLike = {
      async launchPersistentContext(userDataDir, options) {
        launchCalls.push(options);
        return chromium.launchPersistentContext(userDataDir, {
          headless: true,
          viewport: options.viewport,
          args: options.args ? [...options.args] : undefined,
        });
      },
    };

    const controller = new BrowserController({
      profileDir,
      launcher,
      dnsLookup: async (hostname) => {
        if (hostname === 'rebind.metadata.test') {
          return [{ address: '169.254.169.254', family: 4 }];
        }
        if (hostname === 'localhost') {
          return [{ address: '127.0.0.1', family: 4 }];
        }
        throw Object.assign(new Error(`ENOTFOUND ${hostname}`), {
          code: 'ENOTFOUND',
        });
      },
    });

    try {
      // 1. Direct cloud-metadata URLs and DNS-to-metadata fail fast before launching Chromium.
      for (const blockedUrl of [
        'http://169.254.169.254/latest/meta-data/',
        'http://100.100.100.200/latest/meta-data/',
        'http://[fe80::1]/',
        'http://[fd00:ec2::254]/latest/meta-data/',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://rebind.metadata.test/latest/meta-data/',
      ]) {
        await expectNetworkBlocked(
          controller.navigate({ url: blockedUrl, threadId: 'egress-t1' }),
        );
      }
      expect(launchCalls).toHaveLength(0);

      // 2. Local loopback fixture (ADR-0008) stays reachable with --host-resolver-rules and no proxy option.
      const nav = await controller.navigate({
        url: `${fixture.url}/`,
        threadId: 'egress-t1',
      });
      expect(nav.url).toBe(`${fixture.url}/`);
      expect(nav.title).toBe('Desktop Egress Fixture');

      expect(launchCalls).toHaveLength(1);
      const launchOptions = launchCalls[0]!;
      expect(launchOptions.args).toContain(
        '--host-resolver-rules=MAP metadata.google.internal ~NOTFOUND, MAP metadata.goog ~NOTFOUND, MAP instance-data ~NOTFOUND',
      );
      expect(
        launchOptions.args?.some((arg) => arg.includes('--proxy-server')),
      ).toBe(false);
      expect('proxy' in launchOptions).toBe(false);
      expect('serviceWorkers' in launchOptions).toBe(false);

      // 3. Subresource fetch() to 169.254.169.254 from local page is aborted by context.route.
      const snap = await controller.snapshot({ threadId: 'egress-t1' });
      const probeBtnRef = extractRef(snap.snapshot, 'Probe Metadata');
      const metadataLinkRef = extractRef(snap.snapshot, 'Metadata Link');

      await controller.act({
        action: 'click',
        ref: probeBtnRef,
        threadId: 'egress-t1',
      });
      await expect
        .poll(
          async () =>
            (await controller.snapshot({ threadId: 'egress-t1' })).snapshot,
        )
        .toContain('FETCH_BLOCKED');

      // 4. Clicking a link to cloud metadata via browser_act fails with NETWORK_BLOCKED.
      await expectNetworkBlocked(
        controller.act({
          action: 'click',
          ref: metadataLinkRef,
          threadId: 'egress-t1',
        }),
      );

      // 5. Navigating to another loopback route and back still succeeds cleanly.
      await controller.navigate({
        url: `${fixture.url}/`,
        threadId: 'egress-t1',
      });
      const freshSnap = await controller.snapshot({ threadId: 'egress-t1' });
      const freshSecondRef = extractRef(freshSnap.snapshot, 'Second Page');
      await controller.act({
        action: 'click',
        ref: freshSecondRef,
        threadId: 'egress-t1',
      });
      await expect
        .poll(
          async () =>
            (await controller.snapshot({ threadId: 'egress-t1' })).url,
        )
        .toBe(`${fixture.url}/second`);

      const backNav = await controller.navigate({
        action: 'back',
        threadId: 'egress-t1',
      });
      expect(backNav.url).toBe(`${fixture.url}/`);
    } finally {
      await controller.close();
      await fixture.close();
      rmSync(profileDir, { recursive: true, force: true });
    }
  });
});

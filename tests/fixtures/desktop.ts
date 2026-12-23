import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect, type Page, type TestInfo } from '@playwright/test';
import { resolveE2eConfig, type E2eConfig } from '../kit/config.js';
import {
  launchDesktopApp,
  type LaunchedDesktopApp,
} from '../kit/desktop-launcher.js';
import { assertNoSecretsInAttachments } from '../kit/evidence-guard.js';

export interface DesktopE2eFixtures {
  readonly e2eConfig: E2eConfig;
  readonly registerSecret: (value: string) => void;
  readonly desktop: LaunchedDesktopApp;
  readonly webPage: Page;
  readonly tempDir: string;
}

interface InternalFixtures {
  readonly secretRegistry: string[];
  readonly evidenceGuardHook: void;
}

async function attachFailureDiagnostics(
  page: Page,
  prefix: string,
  testInfo: TestInfo,
): Promise<void> {
  if (testInfo.status === testInfo.expectedStatus || page.isClosed()) {
    return;
  }
  try {
    const snapshot = await page.locator('body').ariaSnapshot();
    await testInfo.attach(`${prefix}-failure-aria-snapshot`, {
      body: Buffer.from(snapshot, 'utf8'),
      contentType: 'text/plain',
    });
  } catch {
    // Ignore snapshot errors when the window is mid-navigation or closing.
  }
  try {
    const screenshot = await page.screenshot({ fullPage: true });
    await testInfo.attach(`${prefix}-failure-screenshot`, {
      body: screenshot,
      contentType: 'image/png',
    });
  } catch {
    // Ignore screenshot errors if window closed before capture.
  }
}

export const test = base.extend<DesktopE2eFixtures & InternalFixtures>({
  e2eConfig: async ({}, use) => {
    await use(resolveE2eConfig());
  },

  secretRegistry: async ({}, use) => {
    await use([]);
  },

  registerSecret: async ({ secretRegistry }, use) => {
    await use((value: string) => {
      if (value.trim().length >= 6) {
        secretRegistry.push(value);
      }
    });
  },

  evidenceGuardHook: [
    async ({ secretRegistry }, use, testInfo) => {
      await use();
      assertNoSecretsInAttachments(testInfo.attachments, {
        forbiddenValues: secretRegistry,
      });
    },
    { auto: true },
  ],

  desktop: async ({ e2eConfig }, use, testInfo) => {
    const launched = await launchDesktopApp(e2eConfig);
    try {
      await use(launched);
    } finally {
      await attachFailureDiagnostics(launched.window, 'desktop', testInfo);
      await launched.close();
    }
  },

  webPage: async ({ page }, use, testInfo) => {
    try {
      await use(page);
    } finally {
      await attachFailureDiagnostics(page, 'web', testInfo);
    }
  },

  tempDir: async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'bots-e2e-desktop-proof-'));
    try {
      await use(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
});

export { expect };

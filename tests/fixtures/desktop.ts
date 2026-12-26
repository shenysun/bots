import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import {
  launchDesktopApp,
  type LaunchedDesktopApp,
} from '../kit/desktop-launcher.js';
import {
  attachFailureAriaSnapshot,
  expect,
  test as base,
  type BaseE2eFixtures,
} from './base.js';

export interface DesktopE2eFixtures extends BaseE2eFixtures {
  readonly desktop: LaunchedDesktopApp;
  readonly webPage: Page;
  readonly tempDir: string;
  readonly trashDir: string;
}

async function attachFailureDiagnostics(
  page: Page,
  prefix: string,
  testInfo: TestInfo,
): Promise<void> {
  if (testInfo.status === testInfo.expectedStatus || page.isClosed()) {
    return;
  }
  await attachFailureAriaSnapshot(
    page,
    `${prefix}-failure-aria-snapshot`,
    testInfo,
  );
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

export const test = base.extend<
  Omit<DesktopE2eFixtures, keyof BaseE2eFixtures>
>({
  desktop: async ({ e2eConfig, trashDir }, use, testInfo) => {
    const launched = await launchDesktopApp(e2eConfig, { trashDir });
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

  trashDir: async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'bots-e2e-desktop-trash-'));
    try {
      await use(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
});

export { expect };

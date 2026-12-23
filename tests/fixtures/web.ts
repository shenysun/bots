import { test as base, expect } from '@playwright/test';
import { resolveE2eConfig, type E2eConfig } from '../kit/config.js';
import { assertNoSecretsInAttachments } from '../kit/evidence-guard.js';

export interface WebE2eFixtures {
  readonly e2eConfig: E2eConfig;
  readonly registerSecret: (value: string) => void;
}

interface InternalFixtures {
  readonly secretRegistry: string[];
  readonly evidenceGuardHook: void;
}

export const test = base.extend<WebE2eFixtures & InternalFixtures>({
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
    async ({ page, secretRegistry }, use, testInfo) => {
      await use();

      if (testInfo.status !== testInfo.expectedStatus && !page.isClosed()) {
        try {
          const snapshot = await page.locator('body').ariaSnapshot();
          await testInfo.attach('failure-aria-snapshot', {
            body: Buffer.from(snapshot, 'utf8'),
            contentType: 'text/plain',
          });
        } catch {
          // Ignore snapshot errors when page is mid-navigation or already closed.
        }
      }

      assertNoSecretsInAttachments(testInfo.attachments, {
        forbiddenValues: secretRegistry,
      });
    },
    { auto: true },
  ],
});

export { expect };

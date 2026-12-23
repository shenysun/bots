import {
  expect,
  test as playwrightTest,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { resolveE2eConfig, type E2eConfig } from '../kit/config.js';
import {
  assertNoSecretsInAttachments,
  recordRunSecrets,
} from '../kit/evidence-guard.js';

export interface BaseE2eFixtures {
  readonly e2eConfig: E2eConfig;
  readonly registerSecret: (value: string) => void;
}

export interface InternalBaseFixtures {
  readonly secretRegistry: string[];
  readonly evidenceGuardHook: void;
}

export async function attachFailureAriaSnapshot(
  page: Page,
  name: string,
  testInfo: TestInfo,
): Promise<void> {
  if (testInfo.status === testInfo.expectedStatus || page.isClosed()) {
    return;
  }
  try {
    const snapshot = await page.locator('body').ariaSnapshot();
    await testInfo.attach(name, {
      body: Buffer.from(snapshot, 'utf8'),
      contentType: 'text/plain',
    });
  } catch {
    // Ignore snapshot errors when the page is mid-navigation or already closed.
  }
}

export const test = playwrightTest.extend<
  BaseE2eFixtures & InternalBaseFixtures
>({
  e2eConfig: async ({}, use) => {
    await use(resolveE2eConfig());
  },

  secretRegistry: async ({}, use) => {
    await use([]);
  },

  registerSecret: async ({ e2eConfig, secretRegistry }, use) => {
    await use((value: string) => {
      if (value.trim().length >= 6) {
        secretRegistry.push(value);
        recordRunSecrets(e2eConfig.runId, [value]);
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
});

export { expect };

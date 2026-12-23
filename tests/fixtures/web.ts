import {
  attachFailureAriaSnapshot,
  expect,
  test as base,
  type BaseE2eFixtures,
} from './base.js';

export type WebE2eFixtures = BaseE2eFixtures;

export interface WebInternalFixtures {
  readonly webFailureSnapshotHook: void;
}

export const test = base.extend<WebInternalFixtures>({
  webFailureSnapshotHook: [
    async ({ page }, use, testInfo) => {
      await use();
      await attachFailureAriaSnapshot(page, 'failure-aria-snapshot', testInfo);
    },
    { auto: true },
  ],
});

export { expect };

import { join } from 'node:path';
import {
  defineConfig,
  devices,
  type PlaywrightTestConfig,
} from '@playwright/test';
import { ensureRunId, resolveE2eConfig } from './kit/config.js';

ensureRunId();
const config = resolveE2eConfig();

const exploreProjects: NonNullable<PlaywrightTestConfig['projects']> = config
  .flags.explore
  ? [
      {
        name: 'explore-web',
        testDir: './explore',
        testMatch: /.*\.(?:explore|spec)\.ts$/,
        testIgnore: /(?:^|\/)desktop-.*\.(?:explore|spec)\.ts$/,
        use: {
          ...devices['Desktop Chrome'],
        },
      },
      {
        name: 'explore-desktop',
        testDir: './explore',
        testMatch: /(?:^|\/)desktop-.*\.(?:explore|spec)\.ts$/,
      },
    ]
  : [];

export default defineConfig({
  testDir: './specs',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  globalSetup: './global-setup.ts',
  outputDir: join(config.artifactsDir, 'test-results'),
  reporter: [
    ['list'],
    ['json', { outputFile: join(config.artifactsDir, 'results.json') }],
    [
      'html',
      { outputFolder: join(config.artifactsDir, 'html-report'), open: 'never' },
    ],
    [
      './kit/evidence-guard.ts',
      { artifactsDir: config.artifactsDir, runId: config.runId },
    ],
  ],
  use: {
    baseURL: config.webUrl,
    // Disable raw trace/HAR/video by default so cookies, auth headers, and tokens are never captured on disk.
    trace: 'off',
    video: 'off',
    screenshot: 'only-on-failure',
    viewport: { width: 1280, height: 800 },
  },
  projects: [
    {
      name: 'web',
      testMatch: /(?:^|[/\\])(?:web-.*|composer-slash-commands)\.spec\.ts$/,
      use: {
        ...devices['Desktop Chrome'],
      },
    },
    {
      name: 'desktop',
      testMatch: /desktop[/\\].*\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
      },
    },
    ...exploreProjects,
  ],
});

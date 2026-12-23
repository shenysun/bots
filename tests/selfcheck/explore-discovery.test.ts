import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { E2E_PACKAGE_ROOT } from '../kit/config.js';

const execFileAsync = promisify(execFile);

const EXPLORE_DIR = join(E2E_PACKAGE_ROOT, 'explore');
const PLAYWRIGHT_BIN = join(
  E2E_PACKAGE_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'playwright.cmd' : 'playwright',
);
const TEMP_WEB_EXPLORE = join(EXPLORE_DIR, 'web-__selfcheck__.explore.ts');
const TEMP_DESKTOP_EXPLORE = join(
  EXPLORE_DIR,
  'desktop-__selfcheck__.explore.ts',
);
const TEMP_SPEC_IN_EXPLORE = join(EXPLORE_DIR, 'web-__selfcheck-guard__.spec.ts');

async function runPlaywrightList(exploreEnabled: boolean): Promise<string> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (exploreEnabled) {
    env.E2E_EXPLORE = '1';
  } else {
    delete env.E2E_EXPLORE;
  }
  const { stdout } = await execFileAsync(PLAYWRIGHT_BIN, ['test', '--list'], {
    cwd: E2E_PACKAGE_ROOT,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return stdout;
}

describe('opt-in exploration discovery gating', () => {
  const createdFiles: string[] = [];

  afterEach(() => {
    for (const file of createdFiles) {
      rmSync(file, { force: true });
    }
    createdFiles.length = 0;
  });

  function writeTempExploreFile(filePath: string, title: string): void {
    mkdirSync(EXPLORE_DIR, { recursive: true });
    writeFileSync(
      filePath,
      `import { test } from '@playwright/test';\ntest(${JSON.stringify(title)}, async () => {});\n`,
      'utf8',
    );
    createdFiles.push(filePath);
  }

  it(
    'excludes tests/explore/ from default --list and appends explore-web + explore-desktop only when E2E_EXPLORE=1',
    async () => {
      writeTempExploreFile(TEMP_WEB_EXPLORE, 'selfcheck web explore probe');
      writeTempExploreFile(TEMP_DESKTOP_EXPLORE, 'selfcheck desktop explore probe');
      writeTempExploreFile(TEMP_SPEC_IN_EXPLORE, 'selfcheck stray spec in explore');

      // Direction 1: Default discovery (E2E_EXPLORE unset) MUST exclude tests/explore/
      const defaultOutput = await runPlaywrightList(false);
      expect(defaultOutput).toContain('[web]');
      expect(defaultOutput).toContain('web-auth-and-thread.spec.ts');
      expect(defaultOutput).not.toContain('[explore-web]');
      expect(defaultOutput).not.toContain('[explore-desktop]');
      expect(defaultOutput).not.toContain('selfcheck web explore probe');
      expect(defaultOutput).not.toContain('selfcheck desktop explore probe');
      expect(defaultOutput).not.toContain('selfcheck stray spec in explore');

      // Direction 2: Opt-in discovery (E2E_EXPLORE=1) MUST include fixed suites AND explore-web + explore-desktop
      const exploreOutput = await runPlaywrightList(true);
      expect(exploreOutput).toContain('[web]');
      expect(exploreOutput).toContain('web-auth-and-thread.spec.ts');

      const lines = exploreOutput.split(/\r?\n/);
      expect(
        lines.some(
          (line) =>
            line.includes('[explore-web]') &&
            line.includes('selfcheck web explore probe'),
        ),
      ).toBe(true);
      expect(
        lines.some(
          (line) =>
            line.includes('[explore-web]') &&
            line.includes('selfcheck stray spec in explore'),
        ),
      ).toBe(true);
      expect(
        lines.some(
          (line) =>
            line.includes('[explore-desktop]') &&
            line.includes('selfcheck desktop explore probe'),
        ),
      ).toBe(true);
      // Ensure desktop explore files are not duplicated into explore-web and vice versa
      expect(
        lines.some(
          (line) =>
            line.includes('[explore-web]') &&
            line.includes('selfcheck desktop explore probe'),
        ),
      ).toBe(false);
      expect(
        lines.some(
          (line) =>
            line.includes('[explore-desktop]') &&
            line.includes('selfcheck web explore probe'),
        ),
      ).toBe(false);
    },
    30_000,
  );
});

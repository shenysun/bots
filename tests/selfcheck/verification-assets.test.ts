import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_WORKTREE_ROOT, E2E_PACKAGE_ROOT } from '../kit/config.js';

const REPO_ROOT = DEFAULT_WORKTREE_ROOT;
const SCENARIOS_DIR = join(E2E_PACKAGE_ROOT, 'scenarios');

const EXPECTED_SCENARIO_FILES = [
  '01-auth-and-thread.md',
  '02-desktop-host-machine-bridge.md',
  '03-execution-approval.md',
  '04-artifact-preview-space.md',
  '05-routine-webhook-trigger.md',
  '06-group-multi-bot-routing.md',
  '07-skill-mounting-and-authoring.md',
  '08-browser-profile-automation.md',
] as const;

const REQUIRED_FOUR_SECTIONS = [
  /^##\s+1\.\s+Sub-features\b/m,
  /^##\s+2\.\s+User-POV Entrypoints\b/m,
  /^##\s+3\.\s+Playwright Driving Steps\b/m,
  /^##\s+4\.\s+Gotchas\b/m,
] as const;

function isGitIgnored(relPath: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '--quiet', relPath], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

describe('verification documentation, skill, policy, and CI integrity', () => {
  it('maintains E2E operations guide (tests/README.md) with key workflows and isolation rules', () => {
    const readmePath = join(E2E_PACKAGE_ROOT, 'README.md');
    expect(existsSync(readmePath)).toBe(true);
    const content = readFileSync(readmePath, 'utf8');

    expect(content).toContain('pnpm test:e2e:doctor');
    expect(content).toContain('pnpm test:e2e:smoke');
    expect(content).toContain('pnpm test:e2e');
    expect(content).toContain('pnpm test:e2e:selfcheck');
    expect(content).toContain('E2E_LIVE=1');
    expect(content).toContain('E2E_EXPLORE=1');
    expect(content).toContain('BOTS_USER_DATA_DIR');
    expect(content).toContain('3100');
    expect(content).toContain('5183');
    expect(content).toContain('tests/artifacts/');
  });

  it('maintains user-POV scenario index, 8 four-section scenario docs with valid spec links, and gap ledger', () => {
    const indexPath = join(SCENARIOS_DIR, 'INDEX.md');
    const gapLedgerPath = join(SCENARIOS_DIR, 'GAP_LEDGER.md');
    expect(existsSync(indexPath)).toBe(true);
    expect(existsSync(gapLedgerPath)).toBe(true);

    const indexContent = readFileSync(indexPath, 'utf8');
    expect(indexContent).toContain('GAP_LEDGER.md');

    const referencedSpecs = new Set<string>();

    for (const fileName of EXPECTED_SCENARIO_FILES) {
      expect(indexContent).toContain(fileName);

      const docPath = join(SCENARIOS_DIR, fileName);
      expect(existsSync(docPath)).toBe(true);
      const doc = readFileSync(docPath, 'utf8');

      for (const sectionPattern of REQUIRED_FOUR_SECTIONS) {
        expect(doc).toMatch(sectionPattern);
      }

      // Every scenario doc must list short sub-feature IDs like S1-1, ..., S8-1
      expect(doc).toMatch(/\bS[1-8]-\d+\b/);

      // Every referenced tests/specs/*.spec.ts file must exist on disk
      const specMatches = [...doc.matchAll(/tests\/specs\/[A-Za-z0-9_./-]+\.spec\.ts/g)];
      expect(specMatches.length).toBeGreaterThan(0);
      for (const match of specMatches) {
        const specRelPath = match[0];
        referencedSpecs.add(specRelPath);
        expect(existsSync(join(REPO_ROOT, specRelPath))).toBe(true);
      }
    }

    // Confirm all 8 core fixed-regression spec files are covered by the scenario map
    expect(referencedSpecs).toContain('tests/specs/web-auth-and-thread.spec.ts');
    expect(referencedSpecs).toContain('tests/specs/desktop/smoke.spec.ts');
    expect(referencedSpecs).toContain(
      'tests/specs/desktop/execution-approval.spec.ts',
    );
    expect(referencedSpecs).toContain('tests/specs/web-artifact.spec.ts');
    expect(referencedSpecs).toContain('tests/specs/web-routine-webhook.spec.ts');
    expect(referencedSpecs).toContain('tests/specs/web-group-routing.spec.ts');
    expect(referencedSpecs).toContain('tests/specs/web-skill-mounting.spec.ts');
    expect(referencedSpecs).toContain(
      'tests/specs/desktop/browser-profile.spec.ts',
    );

    // INDEX.md Known Coverage Gaps must list only remaining open gaps
    const [, knownGapsSection = ''] = indexContent.split(
      /^##\s+Known Coverage Gaps\b/m,
    );
    expect(knownGapsSection).not.toContain('Browser Profile');
    expect(knownGapsSection).toContain('Cloud Sandbox');
    expect(knownGapsSection).toContain('E2B');
    expect(knownGapsSection).not.toContain('Group');
    expect(knownGapsSection).not.toContain('Skill');

    // Gap ledger must keep open gaps (G4-G5) in the open table and promote G1-G3 to S6-S8
    const gapContent = readFileSync(gapLedgerPath, 'utf8');
    const [openSection, promotedSection] = gapContent.split(
      /^##\s+Promoted\s+\(Covered by Fixed E2E\)\s*$/m,
    );
    expect(promotedSection).toBeDefined();

    expect(openSection).not.toContain('Browser Profile');
    expect(openSection).toContain('G4');
    expect(openSection).toContain('Cloud Sandbox');
    expect(openSection).toContain('E2B');
    expect(openSection).toContain('G5');
    expect(openSection).not.toMatch(/^\|\s*\*\*G[1-3]\*\*/m);

    expect(promotedSection).toContain('G1');
    expect(promotedSection).toContain('S6');
    expect(promotedSection).toContain('tests/specs/web-group-routing.spec.ts');
    expect(promotedSection).toContain('G2');
    expect(promotedSection).toContain('S7');
    expect(promotedSection).toContain('tests/specs/web-skill-mounting.spec.ts');
    expect(promotedSection).toContain('G3');
    expect(promotedSection).toContain('S8');
    expect(promotedSection).toContain(
      'tests/specs/desktop/browser-profile.spec.ts',
    );
    expect(promotedSection).toContain('Desktop Host');
    expect(promotedSection).toContain('ADR-0016');
    expect(promotedSection).toContain('skills-native-loading.test.ts');
    expect(promotedSection).toContain('E2E_LIVE=1');
  });

  it('tracks single verify orchestration skill and relative Claude Code symlink without unignoring local state', () => {
    const skillDir = join(REPO_ROOT, '.agents', 'skills', 'verify');
    const skillFile = join(skillDir, 'SKILL.md');
    const claudeSymlink = join(REPO_ROOT, '.claude', 'skills', 'verify');

    expect(existsSync(skillFile)).toBe(true);
    expect(lstatSync(claudeSymlink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(claudeSymlink)).toBe('../../.agents/skills/verify');
    expect(realpathSync(join(claudeSymlink, 'SKILL.md'))).toBe(
      realpathSync(skillFile),
    );

    // .gitignore must allow tracking the skill & symlink while still ignoring local state
    expect(isGitIgnored('.agents/skills/verify/SKILL.md')).toBe(false);
    expect(isGitIgnored('.claude/skills/verify')).toBe(false);
    expect(isGitIgnored('.claude/worktrees/example')).toBe(true);
    expect(isGitIgnored('.claude/settings.local.json')).toBe(true);
    expect(isGitIgnored('.agents/local-cache')).toBe(true);

    const skillContent = readFileSync(skillFile, 'utf8');
    expect(skillContent).toMatch(/^name:\s*verify\b/m);
    expect(skillContent).toContain('dev');
    expect(skillContent).toContain('ticket');
    expect(skillContent).toContain('spec-final');
    expect(skillContent).toContain('pnpm test:e2e:doctor');
    expect(skillContent).toContain('pnpm test:e2e:smoke');
    expect(skillContent).toContain('pnpm test:e2e');
    expect(skillContent).toContain('pnpm test:models');
    expect(skillContent).toContain('pnpm review:checklist');
    expect(skillContent).toContain('PASS');
    expect(skillContent).toContain('FAIL');
    expect(skillContent).toContain('SKIPPED');
    expect(skillContent).toContain('BLOCKED');
    expect(skillContent).toContain('UNVERIFIED');
    expect(skillContent).toMatch(/3\s*(?:rounds?|consecutive)/i);
    expect(skillContent).toContain('S6');
    expect(skillContent).toContain('web-group-routing.spec.ts');
    expect(skillContent).toContain('S7');
    expect(skillContent).toContain('web-skill-mounting.spec.ts');
    expect(skillContent).toContain('S8');
    expect(skillContent).toContain('desktop/browser-profile.spec.ts');

    const gapBulletLine = skillContent
      .split(/\r?\n/)
      .find((line) => line.startsWith('- ') && line.includes('GAP_LEDGER.md'));
    expect(gapBulletLine).toBeDefined();
    expect(gapBulletLine).not.toContain('Browser Profile');
    expect(gapBulletLine).toContain('Cloud Sandbox');
    expect(gapBulletLine).not.toContain('Group');
    expect(gapBulletLine).not.toContain('Skill');
  });

  it('documents sole verify entrypoint and staged verification discipline in AGENTS.md', () => {
    const agentsPath = join(REPO_ROOT, 'AGENTS.md');
    const content = readFileSync(agentsPath, 'utf8');

    expect(content).toContain('.agents/skills/verify/SKILL.md');
    expect(content).toContain('.claude/skills/verify');
    expect(content).toContain('verify-*');
    expect(content).toContain('dev');
    expect(content).toContain('ticket');
    expect(content).toContain('spec-final');
    expect(content).toContain('pnpm test:models');
    expect(content).toContain('pnpm review:checklist');
    expect(content).toMatch(/stitch/i);
    expect(content).toMatch(/flaky/i);
    expect(content).toMatch(/3\s*rounds?/i);
  });

  it('configures CI workflow with check, e2e-web (selfcheck + web project), and JDK 17 models jobs', () => {
    const ciPath = join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
    const ci = readFileSync(ciPath, 'utf8');

    expect(ci).toMatch(/^\s{2}check:/m);
    expect(ci).toContain('pnpm check');

    expect(ci).toMatch(/^\s{2}e2e-web:/m);
    expect(ci).toContain('playwright install');
    expect(ci).toContain('chromium');
    expect(ci).toContain('pnpm test:e2e:selfcheck');
    expect(ci).toContain('--project=web');

    expect(ci).toMatch(/^\s{2}mysql-contract:/m);
    expect(ci).toContain('BOTS_TEST_MYSQL_URL');

    expect(ci).toMatch(/^\s{2}models:/m);
    expect(ci).toMatch(/actions\/setup-java@v\d+/);
    expect(ci).toMatch(/java-version:\s*['"]?17['"]?/);
    expect(ci).toContain('pnpm test:models:install');
    expect(ci).toContain('pnpm test:models');
  });
});

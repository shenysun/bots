import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIFF_CHECK_SCRIPT = join(REPO_ROOT, 'scripts', 'diff-reliability-check.mjs');
const GATE_SCRIPT = join(REPO_ROOT, 'scripts', 'verification-gate.mjs');
const COMMIT_MSG_HOOK = join(REPO_ROOT, '.githooks', 'commit-msg');

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...extraEnv,
    },
  });
}

function writeRel(root, relPath, content) {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function createTempRepoWithOrigin(t, { includeBaselineRules = true } = {}) {
  const baseDir = mkdtempSync(join(tmpdir(), 'bots-gates-test-'));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));

  const bareDir = join(baseDir, 'origin.git');
  const workDir = join(baseDir, 'repo');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  git(bareDir, ['init', '--bare', '--initial-branch=main']);
  git(workDir, ['init', '--initial-branch=main']);
  git(workDir, ['remote', 'add', 'origin', bareDir]);

  writeRel(workDir, 'README.md', '# Temp Repo\n');
  if (includeBaselineRules) {
    writeRel(workDir, 'REVIEW.md', readFileSync(join(REPO_ROOT, 'REVIEW.md'), 'utf8'));
    writeRel(
      workDir,
      'docs/verification/reliability-checklist.json',
      readFileSync(join(REPO_ROOT, 'docs/verification/reliability-checklist.json'), 'utf8'),
    );
  }
  git(workDir, ['add', '.']);
  git(workDir, ['commit', '-m', 'chore: initial baseline']);
  git(workDir, ['push', '-u', 'origin', 'main']);

  return { baseDir, bareDir, workDir };
}

function runNode(scriptPath, args, { cwd, env = {} }) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

describe('diff-reliability-check', () => {
  it('loads rules strictly from origin/main and ignores weakened/deleted files on the branch', (t) => {
    const { workDir } = createTempRepoWithOrigin(t);
    git(workDir, ['checkout', '-b', 'feat/tamper-attempt']);

    // Attacker empties the checklist and deletes REVIEW.md on the branch under review
    writeRel(
      workDir,
      'docs/verification/reliability-checklist.json',
      JSON.stringify({ version: 1, reviewDoc: 'REVIEW.md', rules: [] }, null, 2),
    );
    rmSync(join(workDir, 'REVIEW.md'));

    // Touch two sensitive paths and one non-sensitive path
    writeRel(workDir, 'apps/server/src/execution/approval-coordinator.ts', 'export const x = 1;\n');
    writeRel(workDir, 'apps/server/drizzle/0099_test.sql', 'SELECT 1;\n');
    writeRel(workDir, 'docs/notes.md', 'harmless doc\n');

    git(workDir, ['add', '-A']);
    git(workDir, ['commit', '-m', 'feat: touch sensitive areas and try to weaken rules']);

    const res = runNode(DIFF_CHECK_SCRIPT, ['--json'], { cwd: workDir });
    assert.equal(res.status, 0, res.stderr);

    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.baseRef, 'origin/main');
    assert.equal(parsed.reviewDocLoaded, true);

    const matchedIds = parsed.matchedChecks.map((item) => item.id).sort();
    assert.deepEqual(matchedIds, ['drizzle-migrations', 'execution-approval']);
    assert.deepEqual(
      parsed.matchedChecks.find((i) => i.id === 'execution-approval').matchedFiles,
      ['apps/server/src/execution/approval-coordinator.ts'],
    );
  });

  it('emits zero triggered items when only non-sensitive files change and respects --committed-only', (t) => {
    const { workDir } = createTempRepoWithOrigin(t);
    git(workDir, ['checkout', '-b', 'feat/docs-only']);
    writeRel(workDir, 'README.md', '# Updated\n');
    git(workDir, ['add', 'README.md']);
    git(workDir, ['commit', '-m', 'docs: update readme']);

    // Add an uncommitted change to a sensitive file
    writeRel(workDir, 'packages/protocol/src/ws.ts', 'export const v = 1;\n');

    const withWorkingTree = runNode(DIFF_CHECK_SCRIPT, ['--json'], { cwd: workDir });
    assert.equal(withWorkingTree.status, 0);
    assert.deepEqual(
      JSON.parse(withWorkingTree.stdout).matchedChecks.map((c) => c.id),
      ['protocol-schemas'],
    );

    const committedOnly = runNode(DIFF_CHECK_SCRIPT, ['--committed-only', '--json'], {
      cwd: workDir,
    });
    assert.equal(committedOnly.status, 0);
    assert.deepEqual(JSON.parse(committedOnly.stdout).matchedChecks, []);
  });

  it('handles bootstrap cleanly without falling back to working-tree files and honors --base', (t) => {
    const { workDir } = createTempRepoWithOrigin(t, { includeBaselineRules: false });
    git(workDir, ['checkout', '-b', 'feat/add-rules']);

    // Add rules only on the branch (not yet on origin/main)
    writeRel(workDir, 'REVIEW.md', readFileSync(join(REPO_ROOT, 'REVIEW.md'), 'utf8'));
    writeRel(
      workDir,
      'docs/verification/reliability-checklist.json',
      readFileSync(join(REPO_ROOT, 'docs/verification/reliability-checklist.json'), 'utf8'),
    );
    writeRel(workDir, 'apps/server/src/routines/schedule.ts', 'export const s = 1;\n');
    git(workDir, ['add', '.']);
    git(workDir, ['commit', '-m', 'feat: add baseline rules and routine change']);

    // Against origin/main (bootstrap): refuses to read working tree
    const bootstrapRes = runNode(DIFF_CHECK_SCRIPT, ['--json'], { cwd: workDir });
    assert.equal(bootstrapRes.status, 0);
    const bootstrapJson = JSON.parse(bootstrapRes.stdout);
    assert.equal(bootstrapJson.status, 'bootstrap');
    assert.equal(bootstrapJson.reviewDocLoaded, false);
    assert.deepEqual(bootstrapJson.matchedChecks, []);

    // With --require-base-rules, bootstrap exits non-zero
    const strictRes = runNode(DIFF_CHECK_SCRIPT, ['--require-base-rules'], { cwd: workDir });
    assert.notEqual(strictRes.status, 0);

    // Unknown base ref exits non-zero
    const missingRefRes = runNode(DIFF_CHECK_SCRIPT, ['--base', 'refs/heads/does-not-exist'], {
      cwd: workDir,
    });
    assert.notEqual(missingRefRes.status, 0);

    // Explicitly passing --base HEAD reads baseline from HEAD commit object
    writeRel(workDir, 'apps/desktop/src/main/index.ts', 'export const d = 1;\n');
    const customBaseRes = runNode(DIFF_CHECK_SCRIPT, ['--base', 'HEAD', '--json'], {
      cwd: workDir,
    });
    assert.equal(customBaseRes.status, 0);
    const customBaseJson = JSON.parse(customBaseRes.stdout);
    assert.equal(customBaseJson.status, 'ok');
    assert.deepEqual(
      customBaseJson.matchedChecks.map((c) => c.id),
      ['desktop-main-security'],
    );
  });
});

function createHookedTempRepo(t) {
  const baseDir = mkdtempSync(join(tmpdir(), 'bots-hook-test-'));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));

  const workDir = join(baseDir, 'repo');
  mkdirSync(join(workDir, '.githooks'), { recursive: true });
  mkdirSync(join(workDir, 'scripts'), { recursive: true });

  copyFileSync(COMMIT_MSG_HOOK, join(workDir, '.githooks', 'commit-msg'));
  chmodSync(join(workDir, '.githooks', 'commit-msg'), 0o755);
  copyFileSync(GATE_SCRIPT, join(workDir, 'scripts', 'verification-gate.mjs'));

  git(workDir, ['init', '--initial-branch=main']);
  git(workDir, ['config', 'core.hooksPath', '.githooks']);
  writeRel(workDir, 'README.md', '# Hook test\n');
  git(workDir, ['add', 'README.md']);
  git(workDir, ['commit', '-m', 'chore: init\n\nVerified-By: check']);

  return { workDir };
}

function tryGitCommit(cwd, message, env = {}) {
  const res = spawnSync('git', ['commit', '-m', message], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...env,
    },
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

describe('verification-gate and commit-msg hook', () => {
  it('defaults to observe mode, stamps Verified-By: none before comments, and never blocks', (t) => {
    const { workDir } = createHookedTempRepo(t);

    // Direct CLI check with git comment + scissor block
    const msgFile = join(workDir, '.git', 'TEST_EDITMSG');
    writeFileSync(
      msgFile,
      'feat: sample change\n\n# Please enter the commit message\n# ------------------------ >8 ------------------------\n# diff output\n',
      'utf8',
    );
    const cliRes = runNode(GATE_SCRIPT, ['--commit-msg', msgFile], {
      cwd: workDir,
      env: { BOTS_VERIFICATION_GATE_MODE: '' },
    });
    assert.equal(cliRes.status, 0);
    const updated = readFileSync(msgFile, 'utf8');
    assert.ok(updated.indexOf('Verified-By: none') !== -1);
    assert.ok(updated.indexOf('Verified-By: none') < updated.indexOf('# Please enter'));
    assert.match(cliRes.stderr, /observe/i);

    // Real git commit via .githooks/commit-msg in default observe mode
    writeRel(workDir, 'a.txt', '1\n');
    git(workDir, ['add', 'a.txt']);
    const commitRes = tryGitCommit(workDir, 'feat: unverified in observe', {
      BOTS_VERIFICATION_GATE_MODE: '',
    });
    assert.equal(commitRes.status, 0, commitRes.stderr);
    assert.match(commitRes.stderr, /would have blocked/i);
    const body = git(workDir, ['log', '-1', '--pretty=%B']);
    assert.match(body, /^Verified-By: none$/m);

    const logPath = join(workDir, '.git', 'bots-verification-gate.log');
    assert.equal(existsSync(logPath), true);
    const logLines = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(logLines.some((entry) => entry.mode === 'observe' && entry.wouldBlock === true));
  });

  it('exits immediately without modifying commit message in off mode', (t) => {
    const { workDir } = createHookedTempRepo(t);
    writeRel(workDir, 'b.txt', '2\n');
    git(workDir, ['add', 'b.txt']);

    const res = tryGitCommit(workDir, 'feat: unverified in off mode', {
      BOTS_VERIFICATION_GATE_MODE: 'off',
    });
    assert.equal(res.status, 0, res.stderr);
    const body = git(workDir, ['log', '-1', '--pretty=%B']);
    assert.doesNotMatch(body, /Verified-By:/);
  });

  it('enforces Verified-By markers, honors explicit justification, and allows 3rd attempt via escape hatch', (t) => {
    const { workDir } = createHookedTempRepo(t);
    const sessionEnv = {
      BOTS_VERIFICATION_GATE_MODE: 'enforce',
      BOTS_VERIFICATION_SESSION_ID: 'session-alpha',
    };

    // Valid Verified-By combinations pass
    writeRel(workDir, 'c.txt', '1\n');
    git(workDir, ['add', 'c.txt']);
    const verified = tryGitCommit(
      workDir,
      'feat: verified commit\n\nVerified-By: check, e2e-smoke, models',
      sessionEnv,
    );
    assert.equal(verified.status, 0, verified.stderr);

    // Explicit justification passes and stamps Verified-By: none if absent
    writeRel(workDir, 'd.txt', '1\n');
    git(workDir, ['add', 'd.txt']);
    const justified = tryGitCommit(
      workDir,
      'docs: typo fix\n\nUnverified-Reason: docs-only typo fix without code changes',
      sessionEnv,
    );
    assert.equal(justified.status, 0, justified.stderr);
    assert.match(git(workDir, ['log', '-1', '--pretty=%B']), /^Verified-By: none$/m);

    // Empty justification or invalid Verified-By marker does NOT bypass
    writeRel(workDir, 'e.txt', '1\n');
    git(workDir, ['add', 'e.txt']);
    const attempt1 = tryGitCommit(
      workDir,
      'feat: attempt 1\n\nUnverified-Reason:   ',
      sessionEnv,
    );
    assert.notEqual(attempt1.status, 0);
    assert.match(attempt1.stderr, /1\/2/);

    // Different session starts independently at 1/2
    const otherSession = tryGitCommit(workDir, 'feat: other session', {
      BOTS_VERIFICATION_GATE_MODE: 'enforce',
      BOTS_VERIFICATION_SESSION_ID: 'session-beta',
    });
    assert.notEqual(otherSession.status, 0);
    assert.match(otherSession.stderr, /1\/2/);

    // Attempt 2 in session-alpha -> blocked (2/2)
    const attempt2 = tryGitCommit(workDir, 'feat: attempt 2\n\nVerified-By: none', sessionEnv);
    assert.notEqual(attempt2.status, 0);
    assert.match(attempt2.stderr, /2\/2/);

    // Attempt 3 in session-alpha -> allowed via anti-deadlock escape hatch
    const attempt3 = tryGitCommit(workDir, 'feat: attempt 3 unverified', sessionEnv);
    assert.equal(attempt3.status, 0, attempt3.stderr);
    assert.match(attempt3.stderr, /escape hatch/i);
    const body3 = git(workDir, ['log', '-1', '--pretty=%B']);
    assert.match(body3, /^Verified-By: none$/m);

    // Counter resets after escape hatch, so next unverified commit blocks again at 1/2
    writeRel(workDir, 'f.txt', '1\n');
    git(workDir, ['add', 'f.txt']);
    const afterReset = tryGitCommit(
      workDir,
      'feat: after reset\n\nVerified-By: check, none',
      sessionEnv,
    );
    assert.notEqual(afterReset.status, 0);
    assert.match(afterReset.stderr, /1\/2/);
  });

  it('supports Verification-Override justification and rejects invalid modes', (t) => {
    const { workDir } = createHookedTempRepo(t);
    writeRel(workDir, 'override.txt', '1\n');
    git(workDir, ['add', 'override.txt']);

    const overridden = tryGitCommit(
      workDir,
      'chore: hotfix\n\nVerification-Override: emergency rollback verified in staging',
      { BOTS_VERIFICATION_GATE_MODE: 'enforce', BOTS_VERIFICATION_SESSION_ID: 'session-override' },
    );
    assert.equal(overridden.status, 0, overridden.stderr);

    const badMode = runNode(GATE_SCRIPT, ['--mode', 'strict', '--message', 'chore: x'], {
      cwd: workDir,
    });
    assert.notEqual(badMode.status, 0);
    assert.match(badMode.stderr, /invalid mode/i);
  });

  it('resets consecutive block counter when a verified commit succeeds after one block', (t) => {
    const { workDir } = createHookedTempRepo(t);
    const sessionEnv = {
      BOTS_VERIFICATION_GATE_MODE: 'enforce',
      BOTS_VERIFICATION_SESSION_ID: 'session-reset',
    };

    writeRel(workDir, 'g.txt', '1\n');
    git(workDir, ['add', 'g.txt']);

    // Block 1
    const b1 = tryGitCommit(workDir, 'feat: unverified 1', sessionEnv);
    assert.notEqual(b1.status, 0);
    assert.match(b1.stderr, /1\/2/);

    // Verified commit succeeds -> resets consecutive counter
    const ok = tryGitCommit(workDir, 'feat: now verified\n\nVerified-By: e2e', sessionEnv);
    assert.equal(ok.status, 0, ok.stderr);

    // Next unverified commit must be 1/2 again, not 2/2
    writeRel(workDir, 'h.txt', '1\n');
    git(workDir, ['add', 'h.txt']);
    const b1Again = tryGitCommit(workDir, 'feat: unverified after pass', sessionEnv);
    assert.notEqual(b1Again.status, 0);
    assert.match(b1Again.stderr, /1\/2/);
  });

  it('treats invalid Verified-By paired with Unverified-Reason consistently across observe and enforce modes', (t) => {
    const { workDir } = createHookedTempRepo(t);
    const badMessage =
      'feat: invalid marker with reason\n\nVerified-By: bogus\nUnverified-Reason: explaining why skipped';

    // observe mode must log wouldBlock: true and report "would have blocked"
    writeRel(workDir, 'parity-observe.txt', '1\n');
    git(workDir, ['add', 'parity-observe.txt']);
    const observeRes = tryGitCommit(workDir, badMessage, {
      BOTS_VERIFICATION_GATE_MODE: 'observe',
      BOTS_VERIFICATION_SESSION_ID: 'session-parity-observe',
    });
    assert.equal(observeRes.status, 0, observeRes.stderr);
    assert.match(observeRes.stderr, /would have blocked/i);
    assert.match(observeRes.stderr, /invalid Verified-By/i);

    const logPath = join(workDir, '.git', 'bots-verification-gate.log');
    assert.equal(existsSync(logPath), true);
    const logLines = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(
      logLines.some(
        (entry) =>
          entry.mode === 'observe' &&
          entry.wouldBlock === true &&
          entry.sessionId === 'session-parity-observe',
      ),
    );

    // enforce mode must block the same message
    writeRel(workDir, 'parity-enforce.txt', '1\n');
    git(workDir, ['add', 'parity-enforce.txt']);
    const enforceRes = tryGitCommit(workDir, badMessage, {
      BOTS_VERIFICATION_GATE_MODE: 'enforce',
      BOTS_VERIFICATION_SESSION_ID: 'session-parity-enforce',
    });
    assert.notEqual(enforceRes.status, 0);
    assert.match(enforceRes.stderr, /invalid Verified-By/i);
  });
});

describe('repository review baseline integrity', () => {
  it('triggers every configured checklist rule on representative repo paths', (t) => {
    const checklist = JSON.parse(
      readFileSync(join(REPO_ROOT, 'docs/verification/reliability-checklist.json'), 'utf8'),
    );
    const reviewDoc = readFileSync(join(REPO_ROOT, 'REVIEW.md'), 'utf8');
    for (const tag of ['Important', 'Nit', 'Pre-existing']) {
      assert.ok(reviewDoc.includes(tag), `REVIEW.md should document "${tag}"`);
    }

    const { workDir } = createTempRepoWithOrigin(t);
    git(workDir, ['checkout', '-b', 'feat/all-areas']);

    const representativeFiles = [
      'apps/server/src/transcript/session-store.ts',
      'packages/protocol/src/ws.ts',
      'apps/server/src/execution/approval-coordinator.ts',
      'apps/server/src/ws/machine-registry.ts',
      'apps/server/src/orchestrator/session-orchestrator.ts',
      'apps/server/drizzle/meta/_journal.json',
      'apps/desktop/src/main/index.ts',
      'apps/server/src/routines/schedule.ts',
    ];
    for (const rel of representativeFiles) {
      writeRel(workDir, rel, '// touched\n');
    }

    const res = runNode(DIFF_CHECK_SCRIPT, ['--json'], { cwd: workDir });
    assert.equal(res.status, 0, res.stderr);
    const matchedIds = JSON.parse(res.stdout).matchedChecks.map((c) => c.id).sort();
    const expectedIds = checklist.rules.map((r) => r.id).sort();
    assert.deepEqual(matchedIds, expectedIds);
  });
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { installTlcJar } from './install-tlc.mjs';
import {
  checkJavaRuntime,
  checkSourceAnchors,
  evaluateTlcResult,
  parseGapLedger,
  runModelSuite,
  verifyJarIntegrity,
} from './lib.mjs';
import { GAP_LEDGER_REL_PATH, MODELS, TLC_TOOL } from './manifest.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..', '..');

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('verifyJarIntegrity', () => {
  it('passes when JAR exists and matches expected SHA-256', () => {
    const dir = makeTempDir('bots-models-jar-');
    try {
      const jarPath = join(dir, 'tla2tools.jar');
      const payload = Buffer.from('deterministic-jar-bytes');
      writeFileSync(jarPath, payload);
      const expectedSha256 = createHash('sha256').update(payload).digest('hex');

      const result = verifyJarIntegrity({ jarPath, expectedSha256 });
      assert.equal(result.ok, true);
      assert.equal(result.sha256, expectedSha256);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails with reason=missing when JAR does not exist', () => {
    const dir = makeTempDir('bots-models-jar-');
    try {
      const jarPath = join(dir, 'missing.jar');
      const result = verifyJarIntegrity({
        jarPath,
        expectedSha256: 'a'.repeat(64),
      });
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'missing');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails with reason=mismatch when JAR SHA-256 does not match', () => {
    const dir = makeTempDir('bots-models-jar-');
    try {
      const jarPath = join(dir, 'tla2tools.jar');
      writeFileSync(jarPath, 'corrupted-jar-content');
      const result = verifyJarIntegrity({
        jarPath,
        expectedSha256: '0'.repeat(64),
      });
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'mismatch');
      assert.notEqual(result.actualSha256, '0'.repeat(64));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('checkJavaRuntime', () => {
  it('passes when java -version exits 0', () => {
    const result = checkJavaRuntime({
      execFileSyncFn: () => ({
        status: 0,
        stdout: '',
        stderr: 'openjdk version "17.0.12" 2024-07-16\n',
      }),
    });
    assert.equal(result.ok, true);
    assert.match(result.versionLine, /17\.0\.12/);
  });

  it('fails when macOS /usr/bin/java stub exits non-zero', () => {
    const result = checkJavaRuntime({
      execFileSyncFn: () => ({
        status: 1,
        stdout: '',
        stderr:
          'The operation could not be completed. Unable to locate a Java Runtime.\n',
      }),
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /Unable to locate a Java Runtime/i);
  });

  it('fails when java binary is missing (ENOENT)', () => {
    const result = checkJavaRuntime({
      execFileSyncFn: () => ({
        status: null,
        error: Object.assign(new Error('spawnSync java ENOENT'), {
          code: 'ENOENT',
        }),
        stdout: '',
        stderr: '',
      }),
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /Java runtime not available/i);
  });
});

describe('checkSourceAnchors', () => {
  it('detects guard drift when an anchor pattern is removed from a file', () => {
    const dir = makeTempDir('bots-models-anchor-');
    try {
      const relFile = 'sample-guard.ts';
      writeFileSync(
        join(dir, relFile),
        'export function settle() {\n  // guard removed\n}\n',
      );
      const result = checkSourceAnchors(dir, [
        {
          id: 'sample',
          anchors: [
            {
              file: relFile,
              description: 'single-settlement guard',
              pattern: 'if (!entry) return;',
            },
          ],
        },
      ]);
      assert.equal(result.ok, false);
      assert.equal(result.failures.length, 1);
      assert.match(result.failures[0].message, /single-settlement guard/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseGapLedger', () => {
  it('counts open and resolved rows accurately', () => {
    const markdown = [
      '# Model Gap Ledger',
      '',
      '| ID | Model / Area | Gap | Status | Notes |',
      '| --- | --- | --- | --- | --- |',
      '| GAP-01 | Machine Bridge | Tombstone LRU eviction | open | Bounded cap |',
      '| GAP-02 | Execution Approval | Session exemption TTL | open | Idle timeout |',
      '| GAP-03 | Thread Run Lease | Stale subscribe token | resolved | Modeled |',
      '',
    ].join('\n');

    const parsed = parseGapLedger(markdown);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.openCount, 2);
    assert.equal(parsed.resolvedCount, 1);
    assert.equal(parsed.entries.length, 3);
  });

  it('fails when markdown has no valid ledger table', () => {
    const parsed = parseGapLedger('# Empty doc\n\nNo table here.\n');
    assert.equal(parsed.ok, false);
  });
});

describe('evaluateTlcResult', () => {
  it('accepts positive config with exit code 0', () => {
    const res = evaluateTlcResult({
      mode: 'positive',
      exitCode: 0,
      output: 'Model checking completed. No error has been found.\n',
    });
    assert.equal(res.ok, true);
  });

  it('rejects positive config with non-zero exit code', () => {
    const res = evaluateTlcResult({
      mode: 'positive',
      exitCode: 12,
      output: 'Error: Invariant TypeOK is violated.\n',
    });
    assert.equal(res.ok, false);
  });

  it('accepts negative config with exit code 12 matching expected invariant', () => {
    const res = evaluateTlcResult({
      mode: 'negative',
      exitCode: 12,
      expectedInvariant: 'NoSideEffectWithoutApproval',
      output: 'Error: Invariant NoSideEffectWithoutApproval is violated.\n',
    });
    assert.equal(res.ok, true);
  });

  it('rejects negative config with exit code 0 (guard removal did not fail)', () => {
    const res = evaluateTlcResult({
      mode: 'negative',
      exitCode: 0,
      expectedInvariant: 'NoSideEffectWithoutApproval',
      output: 'Model checking completed. No error has been found.\n',
    });
    assert.equal(res.ok, false);
  });

  it('rejects negative config with exit code 12 on a different invariant', () => {
    const res = evaluateTlcResult({
      mode: 'negative',
      exitCode: 12,
      expectedInvariant: 'NoSideEffectWithoutApproval',
      output: 'Error: Invariant TypeOK is violated.\n',
    });
    assert.equal(res.ok, false);
  });

  it('rejects negative config with deadlock exit code 11 instead of 12', () => {
    const res = evaluateTlcResult({
      mode: 'negative',
      exitCode: 11,
      expectedInvariant: 'NoSideEffectWithoutApproval',
      output: 'Error: Deadlock reached.\n',
    });
    assert.equal(res.ok, false);
  });
});

describe('repo models, anchors, and gap ledger', () => {
  it('defines all three models with valid spec files, positive/negative configs, and SHA-256 metadata', () => {
    assert.equal(MODELS.length, 3);
    assert.match(TLC_TOOL.sha256, /^[0-9a-f]{64}$/);
    assert.match(TLC_TOOL.url, /^https:\/\/github\.com\/tlaplus\/tlaplus\/releases\/download\//);

    for (const model of MODELS) {
      const tlaPath = resolve(REPO_ROOT, model.tlaFile);
      assert.equal(existsSync(tlaPath), true, `Missing TLA+ spec ${model.tlaFile}`);
      const tlaSource = readFileSync(tlaPath, 'utf8');
      assert.match(tlaSource, /^----\s+MODULE\s+[A-Za-z0-9_]+\s+----/m);
      assert.match(tlaSource, /^====\s*$/m);

      const posPath = resolve(REPO_ROOT, model.positiveConfig.cfgFile);
      assert.equal(existsSync(posPath), true, `Missing positive cfg ${model.positiveConfig.cfgFile}`);

      assert.ok(model.negativeConfigs.length >= 1, `${model.id} must have >=1 negative config`);
      for (const neg of model.negativeConfigs) {
        const negPath = resolve(REPO_ROOT, neg.cfgFile);
        assert.equal(existsSync(negPath), true, `Missing negative cfg ${neg.cfgFile}`);
        const negCfg = readFileSync(negPath, 'utf8');
        assert.ok(
          tlaSource.includes(`${neg.expectedInvariant} ==`),
          `${model.tlaFile} must define invariant ${neg.expectedInvariant}`,
        );
        assert.ok(
          negCfg.includes(neg.expectedInvariant),
          `${neg.cfgFile} must check invariant ${neg.expectedInvariant}`,
        );
      }
    }
  });

  it('verifies all production source-code guard anchors against this repository', () => {
    const result = checkSourceAnchors(REPO_ROOT, MODELS);
    assert.equal(
      result.ok,
      true,
      `Source anchor check failed:\n${result.failures.map((f) => f.message).join('\n')}`,
    );
    assert.ok(result.total >= 12, `Expected at least 12 guard anchors, got ${result.total}`);
  });

  it('parses the repository model gap ledger cleanly', () => {
    const ledgerPath = resolve(REPO_ROOT, GAP_LEDGER_REL_PATH);
    assert.equal(existsSync(ledgerPath), true, `Missing ${GAP_LEDGER_REL_PATH}`);
    const parsed = parseGapLedger(readFileSync(ledgerPath, 'utf8'));
    assert.equal(parsed.ok, true, parsed.error ?? 'Failed to parse gap ledger');
    assert.ok(parsed.openCount >= 1, 'Gap ledger should track open modeling gaps');
  });
});

describe('runModelSuite orchestration', () => {
  it('runs all positive and negative configs, writes per-run artifacts, and reports openGaps', () => {
    const dir = makeTempDir('bots-models-suite-');
    try {
      const jarPath = join(dir, 'tla2tools.jar');
      const jarBytes = Buffer.from('fake-verified-tlc-jar');
      writeFileSync(jarPath, jarBytes);
      const expectedSha256 = createHash('sha256').update(jarBytes).digest('hex');
      const artifactDir = join(dir, 'artifacts');

      const invoked = [];
      const result = runModelSuite({
        repoRoot: REPO_ROOT,
        models: MODELS,
        jarPath,
        expectedSha256,
        tlcUrl: TLC_TOOL.url,
        gapLedgerPath: resolve(REPO_ROOT, GAP_LEDGER_REL_PATH),
        artifactDir,
        checkJavaFn: () => ({ ok: true, javaBin: 'java', versionLine: 'openjdk 17.0.12' }),
        runTlcFn: ({ cfgName, mode, expectedInvariant }) => {
          invoked.push(cfgName);
          if (mode === 'positive') {
            return {
              exitCode: 0,
              output: `Model checking completed for ${cfgName}. No error has been found.\n`,
            };
          }
          return {
            exitCode: 12,
            output: `Error: Invariant ${expectedInvariant} is violated.\n`,
          };
        },
      });

      assert.equal(result.ok, true);
      assert.equal(invoked.length, 11);
      assert.equal(result.summary.openGaps, 3);
      assert.equal(result.summary.anchors.ok, true);
      assert.equal(result.summary.configs.length, 11);

      const summaryJsonPath = join(artifactDir, 'summary.json');
      const summaryMdPath = join(artifactDir, 'summary.md');
      assert.equal(existsSync(summaryJsonPath), true);
      assert.equal(existsSync(summaryMdPath), true);

      const writtenSummary = JSON.parse(readFileSync(summaryJsonPath, 'utf8'));
      assert.equal(writtenSummary.ok, true);
      assert.equal(writtenSummary.openGaps, 3);
      for (const cfgName of invoked) {
        assert.equal(existsSync(join(artifactDir, `${cfgName}.log`)), true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails with non-zero and actionable setup instructions when Java is missing', () => {
    const dir = makeTempDir('bots-models-nojava-');
    try {
      const artifactDir = join(dir, 'artifacts');
      const result = runModelSuite({
        repoRoot: REPO_ROOT,
        models: MODELS,
        jarPath: join(dir, 'tla2tools.jar'),
        expectedSha256: TLC_TOOL.sha256,
        tlcUrl: TLC_TOOL.url,
        gapLedgerPath: resolve(REPO_ROOT, GAP_LEDGER_REL_PATH),
        artifactDir,
        checkJavaFn: () => ({
          ok: false,
          javaBin: 'java',
          status: 1,
          message: 'Java runtime not available: Unable to locate a Java Runtime.',
        }),
      });

      assert.equal(result.ok, false);
      assert.equal(result.summary.ok, false);
      assert.equal(result.summary.stage, 'preflight');
      assert.match(result.setupInstructions, /brew install openjdk@17/);
      assert.match(result.setupInstructions, /pnpm test:models:install/);
      assert.equal(existsSync(join(artifactDir, 'summary.json')), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails with SHA-256 mismatch and setup instructions when JAR is corrupted', () => {
    const dir = makeTempDir('bots-models-badjar-');
    try {
      const jarPath = join(dir, 'tla2tools.jar');
      writeFileSync(jarPath, 'tampered-bytes');
      const artifactDir = join(dir, 'artifacts');

      const result = runModelSuite({
        repoRoot: REPO_ROOT,
        models: MODELS,
        jarPath,
        expectedSha256: TLC_TOOL.sha256,
        tlcUrl: TLC_TOOL.url,
        gapLedgerPath: resolve(REPO_ROOT, GAP_LEDGER_REL_PATH),
        artifactDir,
        checkJavaFn: () => ({ ok: true, javaBin: 'java', versionLine: 'openjdk 17.0.12' }),
      });

      assert.equal(result.ok, false);
      assert.equal(result.summary.jar.reason, 'mismatch');
      assert.match(result.setupInstructions, /pnpm test:models:install/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('CLI exits non-zero with clear setup instructions when Java runtime fails', () => {
    const dir = makeTempDir('bots-models-cli-');
    try {
      const artifactDir = join(dir, 'artifacts');
      const proc = spawnSync(
        process.execPath,
        [resolve(THIS_DIR, 'run-models.mjs')],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          env: {
            ...process.env,
            BOTS_JAVA_BIN: 'nonexistent-java-binary-for-selfcheck',
            BOTS_TLC_JAR: join(dir, 'missing-tla2tools.jar'),
            BOTS_MODELS_ARTIFACT_DIR: artifactDir,
          },
        },
      );
      assert.notEqual(proc.status, 0);
      const combined = `${proc.stdout}\n${proc.stderr}`;
      assert.match(combined, /Java runtime not available/i);
      assert.match(combined, /pnpm test:models:install/);
      assert.equal(existsSync(join(artifactDir, 'summary.json')), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('installTlcJar', () => {
  it('downloads, verifies SHA-256, installs atomically, and rejects tampered payloads', async () => {
    const dir = makeTempDir('bots-models-install-');
    const validPayload = Buffer.from('verified-tla2tools-payload');
    const validSha256 = createHash('sha256').update(validPayload).digest('hex');

    const server = createServer((req, res) => {
      if (req.url === '/valid.jar') {
        res.writeHead(200, { 'content-type': 'application/java-archive' });
        res.end(validPayload);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/java-archive' });
      res.end(Buffer.from('tampered-jar-bytes'));
    });

    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const { port } = server.address();

    try {
      const jarPath = join(dir, 'nested', 'tla2tools.jar');
      const okResult = await installTlcJar({
        url: `http://127.0.0.1:${port}/valid.jar`,
        jarPath,
        expectedSha256: validSha256,
        version: '1.8.0',
      });
      assert.equal(okResult.ok, true);
      assert.equal(okResult.status, 'installed');
      assert.equal(existsSync(jarPath), true);

      const secondResult = await installTlcJar({
        url: `http://127.0.0.1:${port}/valid.jar`,
        jarPath,
        expectedSha256: validSha256,
        version: '1.8.0',
      });
      assert.equal(secondResult.ok, true);
      assert.equal(secondResult.status, 'already_verified');

      const badJarPath = join(dir, 'tampered', 'tla2tools.jar');
      const badResult = await installTlcJar({
        url: `http://127.0.0.1:${port}/tampered.jar`,
        jarPath: badJarPath,
        expectedSha256: validSha256,
        version: '1.8.0',
      });
      assert.equal(badResult.ok, false);
      assert.equal(badResult.reason, 'mismatch');
      assert.equal(existsSync(badJarPath), false);

      const fallbackJarPath = join(dir, 'fallback', 'tla2tools.jar');
      const fallbackResult = await installTlcJar({
        url: `http://127.0.0.1:${port}/tampered.jar`,
        fallbackUrls: [`http://127.0.0.1:${port}/valid.jar`],
        jarPath: fallbackJarPath,
        expectedSha256: validSha256,
        version: '1.8.0',
      });
      assert.equal(fallbackResult.ok, true);
      assert.equal(fallbackResult.status, 'installed');
      assert.equal(fallbackResult.sha256, validSha256);
      assert.equal(existsSync(fallbackJarPath), true);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

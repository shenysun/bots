import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { FullResult } from '@playwright/test/reporter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertNoSecretsInAttachments,
  EvidenceGuardReporter,
  getRunSecretsFilePath,
  recordRunSecrets,
  scanDirectoryForSecrets,
  scanTextForSecrets,
} from '../kit/evidence-guard.js';

describe('evidence-guard credential scanner', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'bots-evidence-guard-'));
    tempDirs.push(dir);
    return dir;
  }

  it('passes clean preflight and ARIA snapshot artifacts', () => {
    const cleanJson = JSON.stringify({
      status: 'READY',
      service: 'bots-server',
      storageMode: 'memory',
      buildCommit: 'c3d694b',
    });
    expect(scanTextForSecrets(cleanJson, 'preflight.json')).toEqual([]);
  });

  it('detects session cookies, bearer tokens, webhook tokens, and JSON password fields', () => {
    const cookieHits = scanTextForSecrets(
      'Cookie: bots_session=abcdef1234567890',
      'headers.txt',
    );
    expect(cookieHits.map((f) => f.rule)).toContain('session-cookie');

    const bearerHits = scanTextForSecrets(
      'Authorization: Bearer tok_0123456789abcdef012345',
      'request.txt',
    );
    expect(bearerHits.map((f) => f.rule)).toContain('bearer-token');

    const webhookToken = ['rtk', 'AbCdEfGhIjKlMnOpQrSt'].join('_');
    const webhookHits = scanTextForSecrets(
      `url=http://127.0.0.1:3100/api/webhooks/routines/r1?token=${webhookToken}`,
      'webhook.log',
    );
    expect(webhookHits.map((f) => f.rule)).toContain('routine-webhook-token');

    const jsonHits = scanTextForSecrets(
      JSON.stringify({ email: 'user@example.com', sessionToken: 'secret-val-123' }),
      'auth.json',
    );
    expect(jsonHits.map((f) => f.rule)).toContain('sensitive-json-field');
  });

  it('detects provider API key patterns without exposing raw secret in findings', () => {
    // Construct synthetic provider keys dynamically so static secret scanners do not trigger on test code.
    const fakeAnthropicKey = ['sk', 'ant', 'api03', 'abcdefghijklmnop1234'].join('-');
    const fakeGithubPat = ['ghp', 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6'].join('_');

    const hits = scanTextForSecrets(
      `ANTHROPIC=${fakeAnthropicKey}\nGH=${fakeGithubPat}`,
      'env.txt',
    );
    expect(hits.map((f) => f.rule)).toEqual(
      expect.arrayContaining(['provider-api-key']),
    );
    for (const hit of hits) {
      expect(hit.redactedPreview).not.toContain(fakeAnthropicKey);
      expect(hit.redactedPreview).not.toContain(fakeGithubPat);
    }
  });

  it('detects explicit forbidden values such as test passwords in attachments and directories', () => {
    const testPassword = 'E2e-Smoke-Password-9876!';
    const dir = makeTempDir();
    const leakFile = join(dir, 'trace-note.txt');
    writeFileSync(leakFile, `submitted login with ${testPassword}\n`, 'utf8');

    const dirFindings = scanDirectoryForSecrets(dir, {
      forbiddenValues: [testPassword],
    });
    expect(dirFindings).toHaveLength(1);
    expect(dirFindings[0]?.rule).toBe('forbidden-value');

    expect(() =>
      assertNoSecretsInAttachments(
        [
          {
            name: 'debug-log',
            contentType: 'text/plain',
            body: Buffer.from(`password=${testPassword}`, 'utf8'),
          },
        ],
        { forbiddenValues: [testPassword] },
      ),
    ).toThrow(/Credential leak detected/);
  });

  it('ignores binary image files during directory scans', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'failure.png'), 'bots_session=not-really-text');
    writeFileSync(join(dir, 'results.json'), JSON.stringify({ status: 'passed' }));

    expect(scanDirectoryForSecrets(dir)).toEqual([]);
  });

  it('scans .html report artifacts for secret patterns and forbidden values', () => {
    const dir = makeTempDir();
    const htmlDir = join(dir, 'html-report');
    mkdirSync(htmlDir, { recursive: true });
    const testPassword = 'HtmlReport-Secret-Password-42!';
    writeFileSync(
      join(htmlDir, 'index.html'),
      `<!doctype html><html><body><pre>error: failed login with ${testPassword}</pre></body></html>`,
      'utf8',
    );

    const findings = scanDirectoryForSecrets(dir, {
      forbiddenValues: [testPassword],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe('forbidden-value');
    expect(findings[0]?.source).toContain('index.html');
  });

  it('EvidenceGuardReporter.onEnd returns { status: "failed" } on leaked artifacts and undefined when clean', async () => {
    const passingResult: FullResult = {
      status: 'passed',
      startTime: new Date(),
      duration: 25,
    };

    const cleanDir = makeTempDir();
    writeFileSync(
      join(cleanDir, 'results.json'),
      JSON.stringify({ status: 'passed' }),
      'utf8',
    );
    const cleanReporter = new EvidenceGuardReporter({ artifactsDir: cleanDir });
    const cleanOut = await cleanReporter.onEnd(passingResult);
    expect(cleanOut).toBeUndefined();

    const leakedDir = makeTempDir();
    writeFileSync(
      join(leakedDir, 'results.json'),
      JSON.stringify({ stdout: 'Cookie: bots_session=leaked_session_token_value' }),
      'utf8',
    );
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const leakedReporter = new EvidenceGuardReporter({ artifactsDir: leakedDir });
      const leakedOut = await leakedReporter.onEnd(passingResult);
      expect(leakedOut).toEqual({ status: 'failed' });
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('propagates worker-registered secrets via an ephemeral 0600 temp file outside artifactsDir and unlinks it in onEnd', async () => {
    const passingResult: FullResult = {
      status: 'passed',
      startTime: new Date(),
      duration: 40,
    };
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      // 1. Leak in html-report/index.html + results.json caught via worker secrets file
      const runId = `selfcheck-${randomBytes(4).toString('hex')}`;
      const artifactsDir = makeTempDir();
      const htmlDir = join(artifactsDir, 'html-report');
      mkdirSync(htmlDir, { recursive: true });

      const workerPassword = `WorkerPass-${randomBytes(4).toString('hex')}-99!`;
      recordRunSecrets(runId, [workerPassword]);

      const secretsFile = getRunSecretsFilePath(runId);
      expect(existsSync(secretsFile)).toBe(true);
      // Must NOT live inside artifactsDir
      expect(relative(artifactsDir, secretsFile).startsWith('..')).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
      }

      writeFileSync(
        join(artifactsDir, 'results.json'),
        JSON.stringify({ message: `leaked ${workerPassword}` }),
        'utf8',
      );
      writeFileSync(
        join(htmlDir, 'index.html'),
        `<html><body>${workerPassword}</body></html>`,
        'utf8',
      );

      const reporter = new EvidenceGuardReporter({ artifactsDir, runId });
      const out = await reporter.onEnd(passingResult);
      expect(out).toEqual({ status: 'failed' });
      expect(existsSync(secretsFile)).toBe(false);

      // 2. Clean run also deletes the ephemeral secrets file
      const cleanRunId = `selfcheck-clean-${randomBytes(4).toString('hex')}`;
      const cleanDir = makeTempDir();
      recordRunSecrets(cleanRunId, ['CleanRun-Secret-Value-1234!']);
      const cleanSecretsFile = getRunSecretsFilePath(cleanRunId);
      expect(existsSync(cleanSecretsFile)).toBe(true);

      writeFileSync(
        join(cleanDir, 'results.json'),
        JSON.stringify({ status: 'passed' }),
        'utf8',
      );
      const cleanReporter = new EvidenceGuardReporter({
        artifactsDir: cleanDir,
        runId: cleanRunId,
      });
      const cleanOut = await cleanReporter.onEnd(passingResult);
      expect(cleanOut).toBeUndefined();
      expect(existsSync(cleanSecretsFile)).toBe(false);
    } finally {
      stderrSpy.mockRestore();
    }
  });
});

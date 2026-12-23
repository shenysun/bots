import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertNoSecretsInAttachments,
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
});

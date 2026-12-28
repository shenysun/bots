import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { verifyJarIntegrity } from './lib.mjs';
import { TLC_TOOL } from './manifest.mjs';

export async function installTlcJar({
  url,
  fallbackUrls = [],
  jarPath,
  expectedSha256,
  version,
  fetchFn = fetch,
}) {
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  const existing = verifyJarIntegrity({
    jarPath,
    expectedSha256: normalizedExpected,
  });

  if (existing.ok) {
    return {
      ok: true,
      status: 'already_verified',
      sha256: existing.sha256,
      jarPath,
    };
  }

  const candidateUrls = [url, ...fallbackUrls].filter(Boolean);
  let lastFailure = null;

  for (const candidateUrl of candidateUrls) {
    let response;
    try {
      response = await fetchFn(candidateUrl);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      lastFailure = {
        ok: false,
        reason: 'network',
        message:
          `Failed to download TLA+ tools v${version} from ${candidateUrl}: ${detail}. ` +
          `You may set BOTS_TLC_URL to an internal mirror (SHA-256 is still verified against ${normalizedExpected}).`,
      };
      continue;
    }

    if (!response.ok) {
      lastFailure = {
        ok: false,
        reason: 'http',
        message: `Download failed (${response.status} ${response.statusText}) from ${candidateUrl}`,
      };
      continue;
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    const actualSha256 = createHash('sha256').update(bytes).digest('hex');

    if (actualSha256 !== normalizedExpected) {
      lastFailure = {
        ok: false,
        reason: 'mismatch',
        actualSha256,
        expectedSha256: normalizedExpected,
        message:
          `SHA-256 verification FAILED for downloaded tla2tools.jar from ${candidateUrl}: ` +
          `expected ${normalizedExpected}, got ${actualSha256}`,
      };
      continue;
    }

    mkdirSync(dirname(jarPath), { recursive: true });
    const tempPath = `${jarPath}.tmp-${process.pid}`;
    try {
      writeFileSync(tempPath, bytes);
      renameSync(tempPath, jarPath);
    } catch (err) {
      rmSync(tempPath, { force: true });
      throw err;
    }

    return {
      ok: true,
      status: 'installed',
      sha256: actualSha256,
      jarPath,
    };
  }

  return lastFailure;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const THIS_DIR = dirname(fileURLToPath(import.meta.url));
  const REPO_ROOT = resolve(THIS_DIR, '..', '..');
  const jarPath = process.env.BOTS_TLC_JAR
    ? resolve(process.env.BOTS_TLC_JAR)
    : resolve(REPO_ROOT, TLC_TOOL.jarRelPath);
  const url = process.env.BOTS_TLC_URL ?? TLC_TOOL.url;

  process.stdout.write(
    `Checking/installing TLA+ tools v${TLC_TOOL.version} into ${jarPath}...\n`,
  );

  const result = await installTlcJar({
    url,
    fallbackUrls: process.env.BOTS_TLC_URL ? [] : [TLC_TOOL.fallbackUrl],
    jarPath,
    expectedSha256: TLC_TOOL.sha256,
    version: TLC_TOOL.version,
  });

  if (!result.ok) {
    process.stderr.write(`${result.message}\n`);
    process.exit(1);
  }

  const label =
    result.status === 'already_verified'
      ? 'already installed and verified'
      : 'installed and verified';
  process.stdout.write(
    `TLC JAR ${label} (SHA-256 ${result.sha256}) at ${result.jarPath}\n`,
  );
}

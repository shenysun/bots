import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_E2E_HOST = '127.0.0.1';
export const DEFAULT_E2E_SERVER_PORT = 3100;
export const DEFAULT_E2E_WEB_PORT = 5183;

const KIT_DIR = dirname(fileURLToPath(import.meta.url));
export const E2E_PACKAGE_ROOT = resolve(KIT_DIR, '..');
export const DEFAULT_WORKTREE_ROOT = resolve(KIT_DIR, '../..');

export interface E2eFlags {
  readonly live: boolean;
  readonly explore: boolean;
}

export interface E2eConfig {
  readonly worktreeRoot: string;
  readonly runId: string;
  readonly artifactsDir: string;
  readonly serverUrl: string;
  readonly webUrl: string;
  readonly serverPort: number;
  readonly webPort: number;
  readonly isExternalServer: boolean;
  readonly isExternalWeb: boolean;
  readonly expectedCommit: string | null;
  readonly flags: E2eFlags;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid E2E port value: "${raw}"`);
  }
  return parsed;
}

function portFromUrl(urlString: string): number {
  const parsed = new URL(urlString);
  if (parsed.port) {
    return Number(parsed.port);
  }
  return parsed.protocol === 'https:' ? 443 : 80;
}

function createRunId(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  return `run-${stamp}-${randomBytes(3).toString('hex')}`;
}

export function ensureRunId(
  env: Record<string, string | undefined> = process.env,
): string {
  const existing = env.E2E_RUN_ID?.trim();
  if (existing) {
    return existing;
  }
  const generated = createRunId();
  env.E2E_RUN_ID = generated;
  return generated;
}

export function resolveE2eConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  worktreeRoot: string = DEFAULT_WORKTREE_ROOT,
): E2eConfig {
  const rawServerUrl = env.E2E_SERVER_URL?.trim();
  const rawWebUrl = env.E2E_WEB_URL?.trim();
  const isExternalServer = Boolean(rawServerUrl);
  const isExternalWeb = Boolean(rawWebUrl);

  const serverPort = isExternalServer
    ? portFromUrl(rawServerUrl!)
    : parsePort(env.E2E_SERVER_PORT, DEFAULT_E2E_SERVER_PORT);
  const webPort = isExternalWeb
    ? portFromUrl(rawWebUrl!)
    : parsePort(env.E2E_WEB_PORT, DEFAULT_E2E_WEB_PORT);

  const serverUrl = (
    rawServerUrl || `http://${DEFAULT_E2E_HOST}:${serverPort}`
  ).replace(/\/+$/, '');
  const webUrl = (
    rawWebUrl || `http://${DEFAULT_E2E_HOST}:${webPort}`
  ).replace(/\/+$/, '');

  const runId = env.E2E_RUN_ID?.trim() || createRunId();
  const artifactsDir = env.E2E_ARTIFACTS_DIR?.trim()
    ? resolve(env.E2E_ARTIFACTS_DIR.trim())
    : join(worktreeRoot, 'tests', 'artifacts', runId);

  return {
    worktreeRoot: resolve(worktreeRoot),
    runId,
    artifactsDir,
    serverUrl,
    webUrl,
    serverPort,
    webPort,
    isExternalServer,
    isExternalWeb,
    expectedCommit: env.E2E_EXPECTED_COMMIT?.trim() || null,
    flags: {
      live: env.E2E_LIVE === '1',
      explore: env.E2E_EXPLORE === '1',
    },
  };
}

export function getWorktreeHeadCommit(
  worktreeRoot: string = DEFAULT_WORKTREE_ROOT,
): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: worktreeRoot,
      encoding: 'utf8',
      timeout: 3_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

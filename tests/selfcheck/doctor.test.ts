import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runDoctor, type DoctorDeps, type PortOwnerInfo } from '../kit/doctor.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('read-only doctor preflight', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'bots-doctor-selfcheck-'));
    tempDirs.push(dir);
    return dir;
  }

  it('reports READY in pre-launch local mode when dedicated ports are free and writes preflight.json', async () => {
    const worktreeRoot = makeTempDir();
    const artifactsDir = join(worktreeRoot, 'artifacts');

    const report = await runDoctor(
      {
        phase: 'pre-launch',
        worktreeRoot,
        env: { E2E_RUN_ID: 'selfcheck-ready', E2E_ARTIFACTS_DIR: artifactsDir },
      },
      {
        inspectPort: async () => ({ listening: false }),
        fetchFn: async () => new Response('unexpected', { status: 500 }),
      },
    );

    expect(report.status).toBe('READY');
    expect(report.worktreeVerified).toBe(true);
    expect(report.flags).toEqual({ live: false, explore: false });
    expect(report.preflightPath).toBe(join(artifactsDir, 'preflight.json'));
    expect(existsSync(join(artifactsDir, 'preflight.json'))).toBe(true);

    const written = JSON.parse(
      readFileSync(join(artifactsDir, 'preflight.json'), 'utf8'),
    ) as { status: string; worktreeVerified: boolean };
    expect(written.status).toBe('READY');
    expect(written.worktreeVerified).toBe(true);
  });

  it('reports NOT_READY on local port collision and records owner PID and cwd', async () => {
    const worktreeRoot = makeTempDir();
    const artifactsDir = join(worktreeRoot, 'artifacts');
    const otherOwner: PortOwnerInfo = {
      listening: true,
      pid: 42424,
      cwd: '/tmp/some-other-worktree',
      command: 'node',
    };

    const report = await runDoctor(
      {
        phase: 'pre-launch',
        worktreeRoot,
        env: { E2E_RUN_ID: 'selfcheck-collision', E2E_ARTIFACTS_DIR: artifactsDir },
      },
      {
        inspectPort: async (port) =>
          port === 3100 ? otherOwner : { listening: false },
      },
    );

    expect(report.status).toBe('NOT_READY');
    const portCheck = report.checks.find((c) => c.name === 'server-port');
    expect(portCheck?.status).toBe('fail');
    expect(portCheck?.message).toContain('42424');
    expect(portCheck?.message).toContain('/tmp/some-other-worktree');
  });

  it('verifies PID cwd inside current worktree and /healthz metadata in post-launch mode', async () => {
    const worktreeRoot = makeTempDir();
    const artifactsDir = join(worktreeRoot, 'artifacts');

    const deps: DoctorDeps = {
      inspectPort: async (port) => ({
        listening: true,
        pid: port === 3100 ? 1001 : 1002,
        cwd: join(worktreeRoot, port === 3100 ? 'apps/server' : 'apps/web'),
        command: 'node',
      }),
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/healthz')) {
          return jsonResponse({
            ok: true,
            service: 'bots-server',
            devLoginEnabled: true,
            storageMode: 'memory',
            buildCommit: 'abc1234',
          });
        }
        return new Response('<html></html>', { status: 200 });
      },
    };

    const ready = await runDoctor(
      {
        phase: 'post-launch',
        worktreeRoot,
        env: {
          E2E_RUN_ID: 'selfcheck-post-ready',
          E2E_ARTIFACTS_DIR: artifactsDir,
          E2E_EXPECTED_COMMIT: 'abc1234',
        },
      },
      deps,
    );
    expect(ready.status).toBe('READY');
    expect(ready.worktreeVerified).toBe(true);
    expect(ready.target.health?.storageMode).toBe('memory');
    expect(ready.target.health?.buildCommit).toBe('abc1234');

    const foreignPort = await runDoctor(
      {
        phase: 'post-launch',
        worktreeRoot,
        env: {
          E2E_RUN_ID: 'selfcheck-post-foreign',
          E2E_ARTIFACTS_DIR: artifactsDir,
        },
      },
      {
        ...deps,
        inspectPort: async () => ({
          listening: true,
          pid: 9999,
          cwd: '/tmp/completely-unrelated-repo',
          command: 'node',
        }),
      },
    );
    expect(foreignPort.status).toBe('NOT_READY');
    expect(
      foreignPort.checks.some(
        (c) => c.name === 'server-port' && c.status === 'fail',
      ),
    ).toBe(true);
  });

  it('reports NOT_READY when external server is unreachable or buildCommit mismatches', async () => {
    const worktreeRoot = makeTempDir();
    const artifactsDir = join(worktreeRoot, 'artifacts');

    const unreachable = await runDoctor(
      {
        phase: 'pre-launch',
        worktreeRoot,
        env: {
          E2E_RUN_ID: 'selfcheck-ext-down',
          E2E_ARTIFACTS_DIR: artifactsDir,
          E2E_SERVER_URL: 'http://127.0.0.1:3999',
          E2E_WEB_URL: 'http://127.0.0.1:5999',
        },
      },
      {
        fetchFn: async () => {
          throw new Error('ECONNREFUSED');
        },
      },
    );
    expect(unreachable.status).toBe('NOT_READY');
    expect(unreachable.worktreeVerified).toBe(false);
    expect(unreachable.warnings.join(' ')).toMatch(/external/i);

    const mismatch = await runDoctor(
      {
        phase: 'pre-launch',
        worktreeRoot,
        env: {
          E2E_RUN_ID: 'selfcheck-ext-commit',
          E2E_ARTIFACTS_DIR: artifactsDir,
          E2E_SERVER_URL: 'http://127.0.0.1:3999',
          E2E_WEB_URL: 'http://127.0.0.1:5999',
          E2E_EXPECTED_COMMIT: 'expected1',
        },
      },
      {
        fetchFn: async (input) => {
          if (String(input).endsWith('/healthz')) {
            return jsonResponse({
              ok: true,
              service: 'bots-server',
              devLoginEnabled: true,
              storageMode: 'memory',
              buildCommit: 'actual999',
            });
          }
          return new Response('<html></html>', { status: 200 });
        },
      },
    );
    expect(mismatch.status).toBe('NOT_READY');
    expect(mismatch.worktreeVerified).toBe(false);
    expect(
      mismatch.checks.some(
        (c) => c.name === 'server-commit' && c.status === 'fail',
      ),
    ).toBe(true);
  });
});

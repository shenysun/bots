import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDesktopToolCallHandler } from '../src/main/executor/index.js';
import { MAX_SHELL_OUTPUT_BYTES } from '../src/main/executor/types.js';

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Grandchild process ${pid} is still alive after ${timeoutMs}ms`);
}

describe('Desktop Host Local Shell Primitive & Process Tree Cleanup', () => {
  let rootDir: string;
  let handler: ReturnType<typeof createDesktopToolCallHandler>;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), 'bots-desktop-shell-'));
    handler = createDesktopToolCallHandler({ defaultCwd: rootDir });
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('executes commands in custom cwd and truncates oversized stdout/stderr', async () => {
    const subDir = path.join(rootDir, 'sub');
    await mkdir(subDir);
    const res = (await handler(
      'shell',
      {
        cwd: 'sub',
        command:
          'pwd && node -e "process.stdout.write(\'A\'.repeat(80000)); process.stderr.write(\'B\'.repeat(80000));"',
      },
      { callId: 'sh-1', signal: new AbortController().signal },
    )) as {
      exitCode: number;
      stdout: string;
      stderr: string;
      stdoutTruncated: boolean;
      stderrTruncated: boolean;
      cwd: string;
    };

    expect(res.exitCode).toBe(0);
    expect(res.cwd).toBe(subDir);
    expect(res.stdoutTruncated).toBe(true);
    expect(res.stderrTruncated).toBe(true);
    expect(Buffer.byteLength(res.stdout, 'utf8')).toBeLessThanOrEqual(
      MAX_SHELL_OUTPUT_BYTES,
    );
    expect(Buffer.byteLength(res.stderr, 'utf8')).toBeLessThanOrEqual(
      MAX_SHELL_OUTPUT_BYTES,
    );
  });

  it('kills entire descendant process tree on timeout without leaving orphan grandchildren', async () => {
    const pidFile = path.join(rootDir, 'grandchild-timeout.pid');
    // Spawn lightweight POSIX sleep grandchild (~5ms startup) so CPU contention never races timeoutMs
    const command =
      process.platform === 'win32'
        ? `node -e "const { spawn } = require('child_process'); const fs = require('fs'); const c = spawn('node', ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); fs.writeFileSync('${pidFile.replaceAll('\\', '\\\\')}', String(c.pid)); setInterval(() => {}, 1000);"`
        : `sh -c 'sleep 30 & echo $! > "${pidFile}"; wait'`;

    await expect(
      handler(
        'shell',
        { command, timeoutMs: 350 },
        { callId: 'sh-timeout', signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    const grandchildPid = Number((await readFile(pidFile, 'utf8')).trim());
    expect(grandchildPid).toBeGreaterThan(0);
    await waitForProcessExit(grandchildPid);
  });

  it('kills entire descendant process tree immediately on AbortSignal cancellation', async () => {
    const pidFile = path.join(rootDir, 'grandchild-abort.pid');
    const command = `node -e "const { spawn } = require('child_process'); const fs = require('fs'); const c = spawn('node', ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); fs.writeFileSync('${pidFile.replaceAll('\\', '\\\\')}', String(c.pid)); setInterval(() => {}, 1000);"`;

    const controller = new AbortController();
    const promise = handler(
      'shell',
      { command, timeoutMs: 10_000 },
      { callId: 'sh-abort', signal: controller.signal },
    );

    const { readFile } = await import('node:fs/promises');
    let grandchildPid = 0;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const raw = await readFile(pidFile, 'utf8').catch(() => '');
      if (raw.trim()) {
        grandchildPid = Number(raw.trim());
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(grandchildPid).toBeGreaterThan(0);

    controller.abort(new Error('Stop requested'));
    await expect(promise).rejects.toMatchObject({ code: 'EXECUTION_ERROR' });
    await waitForProcessExit(grandchildPid);
  });

  it('kills SIGTERM-ignoring grandchildren via SIGKILL and settles when a detached child holds stdio', async () => {
    const pidFile = path.join(rootDir, 'sigterm-ignore.pid');
    const escapedPath = pidFile.replaceAll('\\', '\\\\');
    const command = `node -e "const { spawn } = require('child_process'); const fs = require('fs'); const c = spawn('node', ['-e', 'process.on(\\'SIGTERM\\', () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' }); fs.writeFileSync('${escapedPath}', String(c.pid)); setInterval(() => {}, 1000);"`;

    await expect(
      handler(
        'shell',
        { command, timeoutMs: 600 },
        { callId: 'sh-sigkill', signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    const grandchildPid = Number((await readFile(pidFile, 'utf8')).trim());
    expect(grandchildPid).toBeGreaterThan(0);
    await waitForProcessExit(grandchildPid, 4000);

    // Detached process (new session) holding stdout pipe settles via hard-deadline fallback
    const detachedPidFile = path.join(rootDir, 'detached.pid');
    const detachedEscaped = detachedPidFile.replaceAll('\\', '\\\\');
    const detachedCmd = `node -e "const { spawn } = require('child_process'); const fs = require('fs'); const c = spawn('node', ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: ['ignore', 1, 2] }); fs.writeFileSync('${detachedEscaped}', String(c.pid)); process.exit(0);"`;
    const startedAt = Date.now();
    await expect(
      handler(
        'shell',
        { command: detachedCmd, timeoutMs: 600 },
        { callId: 'sh-detached', signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(Date.now() - startedAt).toBeLessThan(4000);

    const detachedPid = Number(
      (await readFile(detachedPidFile, 'utf8')).trim(),
    );
    if (detachedPid > 0) {
      try {
        process.kill(detachedPid, 'SIGKILL');
      } catch {
        // Already exited
      }
    }
  });

  it('aborts catastrophic ReDoS search_content in worker thread without blocking main event loop', async () => {
    await writeFile(
      path.join(rootDir, 'redos.txt'),
      `${'a'.repeat(28)}!\n`,
      'utf8',
    );

    const controller = new AbortController();
    let timerFired = false;
    const heartbeat = setTimeout(() => {
      timerFired = true;
    }, 30);

    const searchPromise = handler(
      'search_content',
      { query: '^(a+)+\\1*b$', isRegex: true },
      { callId: 'redos-call', signal: controller.signal },
    );

    // Event loop stays responsive while worker runs, and abort terminates immediately
    await new Promise((r) => setTimeout(r, 60));
    expect(timerFired).toBe(true);
    clearTimeout(heartbeat);

    const abortAt = Date.now();
    controller.abort(new Error('Stop ReDoS'));
    await expect(searchPromise).rejects.toMatchObject({
      code: 'EXECUTION_ERROR',
    });
    expect(Date.now() - abortAt).toBeLessThan(500);
  });
});

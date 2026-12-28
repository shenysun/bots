import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MachineCallDispatcher } from '@bots/client-core';
import {
  scrubSecrets,
  TRUNCATION_MARKER,
  utf8ByteLength,
  type MachineCallResultFrame,
} from '@bots/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDesktopToolCallHandler } from '../src/main/executor/index.js';
import { createBoundedCollector } from '../src/main/executor/shell-runner.js';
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

  it('proves pre-truncation scrubbing byte predicate across 64 KiB boundary with multi-byte UTF-8 prefixes', () => {
    const secret = `sec_test_boundary_${'z'.repeat(60)}_end`;
    const secretBytes = utf8ByteLength(secret);
    const entries = [{ name: 'BOUNDARY_KEY', value: secret }];

    // Test multiple offsets < 64 KiB, including straddling marker cut (65517) and exact 64 KiB (65536)
    const offsets = [
      MAX_SHELL_OUTPUT_BYTES - 50,
      MAX_SHELL_OUTPUT_BYTES - 25,
      MAX_SHELL_OUTPUT_BYTES - 10,
      MAX_SHELL_OUTPUT_BYTES - 1,
    ];

    for (const targetOffset of offsets) {
      // Build a multi-byte UTF-8 prefix (3-byte CJK + 4-byte emoji + ASCII pad) of exact byte length targetOffset
      const cjkBlock = '密'.repeat(10_000); // 30,000 bytes
      const emojiBlock = '🔐'.repeat(5_000); // 20,000 bytes
      const baseBytes = utf8ByteLength(cjkBlock) + utf8ByteLength(emojiBlock);
      const padBytes = targetOffset - baseBytes;
      expect(padBytes).toBeGreaterThan(0);
      const prefix = `${cjkBlock}${emojiBlock}${'p'.repeat(padBytes)}`;
      expect(utf8ByteLength(prefix)).toBe(targetOffset);

      const fullPayload = Buffer.from(
        `${prefix}${secret}${'T'.repeat(5_000)}`,
        'utf8',
      );
      let scrubSawFullSecret = false;
      const collector = createBoundedCollector(MAX_SHELL_OUTPUT_BYTES, {
        extraBytes: secretBytes,
        scrub: (raw) => {
          scrubSawFullSecret = raw.includes(secret);
          return scrubSecrets(raw, entries);
        },
      });

      // Push in odd-sized chunks so multi-byte UTF-8 sequences and the secret split across chunks
      for (let i = 0; i < fullPayload.byteLength; i += 1_009) {
        collector.push(fullPayload.subarray(i, i + 1_009));
      }

      const finalized = collector.finalize();
      expect(scrubSawFullSecret).toBe(true);
      expect(finalized.truncated).toBe(true);
      expect(utf8ByteLength(finalized.text)).toBeLessThanOrEqual(
        MAX_SHELL_OUTPUT_BYTES,
      );
      expect(finalized.text.endsWith(TRUNCATION_MARKER)).toBe(true);
      // Zero prefix bytes of the secret may leak
      expect(finalized.text).not.toContain(secret);
      expect(finalized.text).not.toContain('sec_test');
      expect(finalized.text).not.toContain('sec_');
      if (targetOffset <= MAX_SHELL_OUTPUT_BYTES - 50) {
        expect(finalized.text).toContain('[REDACTED:BOUNDARY_KEY]');
      }
    }

    // Overflowed stream whose scrubbed output shrinks below maxBytes still reports truncated: true
    const maxLenSecret = `sec_test_4k_${'q'.repeat(3_900)}`;
    const shrinkCollector = createBoundedCollector(4_096, {
      extraBytes: 9_999, // must clamp to 4096
      scrub: (raw) =>
        scrubSecrets(raw, [{ name: 'HUGE_KEY', value: maxLenSecret }]),
    });
    shrinkCollector.push(
      Buffer.from(`${maxLenSecret}${maxLenSecret}${'Z'.repeat(2_000)}`, 'utf8'),
    );
    const shrinkRes = shrinkCollector.finalize();
    expect(shrinkRes.truncated).toBe(true);
    expect(shrinkRes.text.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(utf8ByteLength(shrinkRes.text)).toBeLessThanOrEqual(4_096);
    expect(shrinkRes.text).toContain('[REDACTED:HUGE_KEY]');
    expect(shrinkRes.text).not.toContain('sec_test_4k_');
  });

  it('injects secretEnv only into the single /bin/sh child process without mutating parent process.env', async () => {
    const secretVal = 'sec_test_child_env_98765432';
    expect(process.env.TEST_EXEC_SECRET).toBeUndefined();

    const res = (await handler(
      'shell',
      {
        command:
          'len=$(printf "%s" "$TEST_EXEC_SECRET" | wc -c | tr -d " "); echo "len=$len val=$TEST_EXEC_SECRET"; echo "err=$TEST_EXEC_SECRET" >&2',
      },
      {
        callId: 'sh-secret-env',
        signal: new AbortController().signal,
        secretEnv: { TEST_EXEC_SECRET: secretVal },
      },
    )) as {
      exitCode: number;
      stdout: string;
      stderr: string;
    };

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain(`len=${secretVal.length}`);
    expect(res.stdout).toContain('val=[REDACTED:TEST_EXEC_SECRET]');
    expect(res.stderr).toContain('err=[REDACTED:TEST_EXEC_SECRET]');
    expect(res.stdout).not.toContain(secretVal);
    expect(res.stderr).not.toContain(secretVal);
    expect(process.env.TEST_EXEC_SECRET).toBeUndefined();

    // Subsequent call without secretEnv must not inherit the secret
    const followUp = (await handler(
      'shell',
      { command: 'printf "after=%s" "$TEST_EXEC_SECRET"' },
      { callId: 'sh-secret-followup', signal: new AbortController().signal },
    )) as { exitCode: number; stdout: string };
    expect(followUp.exitCode).toBe(0);
    expect(followUp.stdout).toBe('after=');
  });

  it('scrubs secrets straddling the 64 KiB boundary from a real /bin/sh child process with zero prefix leakage', async () => {
    const secretVal = `sec_test_proc_edge_${'k'.repeat(40)}_tail`;
    const command =
      'node -e "const s = process.env.EDGE_SECRET; if (!s) process.exit(42); const p = \'密\'.repeat(10000) + \'🔐\'.repeat(5000) + \'a\'.repeat(65536 - 50000 - 45); process.stdout.write(p + s + \'X\'.repeat(4000)); process.stderr.write(p + s + \'Y\'.repeat(4000));"';

    const res = (await handler(
      'shell',
      { command },
      {
        callId: 'sh-secret-boundary',
        signal: new AbortController().signal,
        secretEnv: { EDGE_SECRET: secretVal },
      },
    )) as {
      exitCode: number;
      stdout: string;
      stderr: string;
      stdoutTruncated: boolean;
      stderrTruncated: boolean;
    };

    expect(res.exitCode).toBe(0);
    expect(res.stdoutTruncated).toBe(true);
    expect(res.stderrTruncated).toBe(true);
    expect(utf8ByteLength(res.stdout)).toBeLessThanOrEqual(
      MAX_SHELL_OUTPUT_BYTES,
    );
    expect(utf8ByteLength(res.stderr)).toBeLessThanOrEqual(
      MAX_SHELL_OUTPUT_BYTES,
    );
    expect(res.stdout).toContain('[REDACTED:EDGE_SECRET]');
    expect(res.stderr).toContain('[REDACTED:EDGE_SECRET]');
    expect(res.stdout).not.toContain('sec_test');
    expect(res.stdout).not.toContain('sec_');
    expect(res.stderr).not.toContain('sec_test');
    expect(res.stderr).not.toContain('sec_');
  });

  it('replays only scrubbed Tombstone output when MachineCallDispatcher runs a real shell tool with secretEnv', async () => {
    const secretVal = 'sec_test_dispatcher_e2e_445566';
    const sent: MachineCallResultFrame[] = [];
    const dispatcher = new MachineCallDispatcher({
      toolHandler: handler,
      sendResult: (frame) => sent.push(frame),
    });
    dispatcher.setGeneration(1);
    dispatcher.setRemoteUseEnabled(true);

    const frame = {
      type: 'machine.call' as const,
      callId: 'sh-tombstone-e2e',
      generation: 1,
      tool: 'shell' as const,
      args: { command: 'echo "out=$E2E_SECRET"' },
      secretEnv: { E2E_SECRET: secretVal },
    };

    dispatcher.handleCall(frame);
    const deadline = Date.now() + 3_000;
    while (sent.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(sent).toHaveLength(1);

    // Replay same callId -> must come directly from Tombstone with only [REDACTED:E2E_SECRET]
    dispatcher.handleCall(frame);
    expect(sent).toHaveLength(2);
    for (const emitted of sent) {
      expect(emitted).toMatchObject({
        callId: 'sh-tombstone-e2e',
        ok: true,
        result: {
          exitCode: 0,
          stdout: 'out=[REDACTED:E2E_SECRET]\n',
        },
      });
      expect(JSON.stringify(emitted)).not.toContain(secretVal);
    }
  });
});

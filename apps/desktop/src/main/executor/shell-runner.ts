import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { stat } from 'node:fs/promises';
import {
  EXECUTION_SECRET_VALUE_MAX_BYTES,
  scrubSecrets,
  type SecretScrubEntry,
} from '@bots/protocol';
import { resolveTargetPath } from './path-guard.js';
import {
  assertAborted,
  DesktopToolError,
  MAX_COMMAND_LENGTH,
  MAX_SHELL_OUTPUT_BYTES,
  resolveProtocolShellTimeoutMs,
  TRUNCATION_MARKER,
  truncateUtf8WithMarker,
  utf8ByteLength,
} from './types.js';

const SIGKILL_GRACE_MS = 400;
const PIPE_DRAIN_DEADLINE_MS = 200;

export interface ShellExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly cwd: string;
}

export function assertShellCommand(command: string): void {
  if (command.trim().length === 0) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      'Shell command must not be empty.',
    );
  }
  if (command.length > MAX_COMMAND_LENGTH) {
    throw new DesktopToolError(
      'PAYLOAD_TOO_LARGE',
      `Shell command exceeds maximum length of ${MAX_COMMAND_LENGTH} characters.`,
    );
  }
}

export function resolveShellTimeoutMs(requestedTimeoutMs?: number): number {
  const resolved = resolveProtocolShellTimeoutMs(requestedTimeoutMs);
  if (!resolved.ok) {
    throw new DesktopToolError('VALIDATION_ERROR', resolved.message);
  }
  return resolved.timeoutMs;
}

async function assertValidCwd(cwd: string): Promise<void> {
  try {
    const info = await stat(cwd);
    if (!info.isDirectory()) {
      throw new DesktopToolError(
        'VALIDATION_ERROR',
        `cwd is not a directory: ${cwd}`,
      );
    }
  } catch (err) {
    if (err instanceof DesktopToolError) throw err;
    throw new DesktopToolError(
      'NOT_FOUND',
      `Working directory not found: ${cwd}`,
    );
  }
}

export interface BoundedCollectorOptions {
  readonly extraBytes?: number;
  readonly scrub?: (text: string) => string;
}

export function createBoundedCollector(
  maxBytes: number,
  options?: BoundedCollectorOptions,
) {
  const extraBytes = Number.isFinite(options?.extraBytes)
    ? Math.min(
        EXECUTION_SECRET_VALUE_MAX_BYTES,
        Math.max(0, Math.floor(options!.extraBytes!)),
      )
    : 0;
  const cap = maxBytes + extraBytes + 64;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let overflowed = false;

  return {
    push(chunk: Buffer) {
      if (chunk.byteLength === 0) return;
      if (totalBytes >= cap) {
        overflowed = true;
        return;
      }
      const remaining = cap - totalBytes;
      if (chunk.byteLength > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        totalBytes = cap;
        overflowed = true;
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
    },
    finalize() {
      const raw = Buffer.concat(chunks).toString('utf8');
      const scrubbed = options?.scrub ? options.scrub(raw) : raw;
      const result = truncateUtf8WithMarker(scrubbed, maxBytes);
      if (!result.truncated && overflowed) {
        const withMarker = `${result.text}${TRUNCATION_MARKER}`;
        if (utf8ByteLength(withMarker) <= maxBytes) {
          return { text: withMarker, truncated: true };
        }
        return truncateUtf8WithMarker(withMarker, maxBytes);
      }
      return result;
    },
  };
}

function buildSecretCollectorOptions(
  secretEnv?: Readonly<Record<string, string>>,
): BoundedCollectorOptions | undefined {
  if (!secretEnv) {
    return undefined;
  }
  const entries: SecretScrubEntry[] = Object.entries(secretEnv).map(
    ([name, value]) => ({ name, value }),
  );
  if (entries.length === 0) {
    return undefined;
  }
  let maxSecretBytes = 0;
  for (const entry of entries) {
    const len = utf8ByteLength(entry.value);
    if (len > maxSecretBytes) {
      maxSecretBytes = len;
    }
  }
  return {
    extraBytes: Math.min(EXECUTION_SECRET_VALUE_MAX_BYTES, maxSecretBytes),
    scrub: (raw) => scrubSecrets(raw, entries),
  };
}

function spawnShellProcess(
  command: string,
  cwd: string,
  secretEnv?: Readonly<Record<string, string>>,
): ChildProcess {
  const env =
    secretEnv && Object.keys(secretEnv).length > 0
      ? { ...process.env, ...secretEnv }
      : undefined;
  if (process.platform === 'win32') {
    return spawn(command, {
      shell: true,
      cwd,
      ...(env ? { env } : {}),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  return spawn('/bin/sh', ['-c', command], {
    cwd,
    ...(env ? { env } : {}),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

function signalProcessGroup(pid: number, sig: 'SIGTERM' | 'SIGKILL'): boolean {
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  }
}

function destroyChildStreams(child: ChildProcess): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}

function terminateWindowsChildTree(
  pid: number,
  child: ChildProcess,
  onForceSettle: () => void,
): () => void {
  execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => undefined);
  const hardTimer = setTimeout(() => {
    destroyChildStreams(child);
    onForceSettle();
  }, SIGKILL_GRACE_MS + PIPE_DRAIN_DEADLINE_MS);
  hardTimer.unref();
  return () => clearTimeout(hardTimer);
}

function terminateUnixChildTree(
  pid: number,
  child: ChildProcess,
  onForceSettle: () => void,
): () => void {
  let hardTimer: ReturnType<typeof setTimeout> | null = null;
  signalProcessGroup(pid, 'SIGTERM');
  let graceTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    graceTimer = null;
    if (isProcessGroupAlive(pid)) {
      signalProcessGroup(pid, 'SIGKILL');
    }
    hardTimer = setTimeout(() => {
      hardTimer = null;
      destroyChildStreams(child);
      onForceSettle();
    }, PIPE_DRAIN_DEADLINE_MS);
    hardTimer.unref();
  }, SIGKILL_GRACE_MS);
  graceTimer.unref();

  return () => {
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    if (hardTimer !== null) {
      clearTimeout(hardTimer);
      hardTimer = null;
    }
  };
}

function terminateChildTree(
  child: ChildProcess,
  onForceSettle: () => void,
): () => void {
  const pid = child.pid;
  if (!pid || pid <= 0) {
    destroyChildStreams(child);
    onForceSettle();
    return () => undefined;
  }
  if (process.platform === 'win32') {
    return terminateWindowsChildTree(pid, child, onForceSettle);
  }
  return terminateUnixChildTree(pid, child, onForceSettle);
}

function buildTerminationError(
  timedOut: boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): DesktopToolError {
  if (timedOut) {
    return new DesktopToolError(
      'TIMEOUT',
      `Shell command timed out after ${timeoutMs}ms`,
    );
  }
  const reason = signal?.reason;
  if (reason instanceof DesktopToolError) {
    return reason;
  }
  return new DesktopToolError(
    'EXECUTION_ERROR',
    reason instanceof Error ? reason.message : 'Shell command aborted',
  );
}

function buildShellSuccessResult(
  code: number | null,
  cwd: string,
  stdoutCollector: ReturnType<typeof createBoundedCollector>,
  stderrCollector: ReturnType<typeof createBoundedCollector>,
): ShellExecResult {
  const out = stdoutCollector.finalize();
  const errOut = stderrCollector.finalize();
  return {
    exitCode: code ?? 1,
    stdout: out.text,
    stderr: errOut.text,
    stdoutTruncated: out.truncated,
    stderrTruncated: errOut.truncated,
    cwd,
  };
}

function canSettleKilledChild(child: ChildProcess): boolean {
  return (
    !child.pid ||
    process.platform === 'win32' ||
    !isProcessGroupAlive(child.pid)
  );
}

function attachShellProcessEvents(
  child: ChildProcess,
  cwd: string,
  stdoutCollector: ReturnType<typeof createBoundedCollector>,
  stderrCollector: ReturnType<typeof createBoundedCollector>,
  state: { isSettled: () => boolean; isKillTriggered: () => boolean; settleSuccess: (res: ShellExecResult) => void; settleError: (err: DesktopToolError) => void },
  terminationErr: () => DesktopToolError,
): void {
  child.stdout?.on('data', (chunk: Buffer) => stdoutCollector.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => stderrCollector.push(chunk));
  child.on('error', (err) => {
    state.settleError(
      new DesktopToolError(
        'EXECUTION_ERROR',
        `Failed to spawn shell command: ${err.message}`,
      ),
    );
  });
  child.on('close', (code) => {
    if (state.isSettled()) return;
    if (state.isKillTriggered()) {
      if (canSettleKilledChild(child)) {
        state.settleError(terminationErr());
      }
      return;
    }
    state.settleSuccess(
      buildShellSuccessResult(code, cwd, stdoutCollector, stderrCollector),
    );
  });
}

function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  secretEnv?: Readonly<Record<string, string>>,
): Promise<ShellExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawnShellProcess(command, cwd, secretEnv);
    const collectorOptions = buildSecretCollectorOptions(secretEnv);
    const stdoutCollector = createBoundedCollector(
      MAX_SHELL_OUTPUT_BYTES,
      collectorOptions,
    );
    const stderrCollector = createBoundedCollector(
      MAX_SHELL_OUTPUT_BYTES,
      collectorOptions,
    );

    let settled = false;
    let timedOut = false;
    let killTriggered = false;
    let clearKillTimers: () => void = () => undefined;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearKillTimers();
      signal?.removeEventListener('abort', onAbort);
    };
    const settleError = (err: DesktopToolError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const settleSuccess = (res: ShellExecResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const triggerKill = () => {
      if (killTriggered) return;
      killTriggered = true;
      clearTimeout(timeoutTimer);
      clearKillTimers = terminateChildTree(child, () => {
        settleError(buildTerminationError(timedOut, timeoutMs, signal));
      });
    };

    const onAbort = () => triggerKill();
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      triggerKill();
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    attachShellProcessEvents(
      child,
      cwd,
      stdoutCollector,
      stderrCollector,
      {
        isSettled: () => settled,
        isKillTriggered: () => killTriggered,
        settleSuccess,
        settleError,
      },
      () => buildTerminationError(timedOut, timeoutMs, signal),
    );
  });
}

export async function executeShell(
  args: { command: string; cwd?: string; timeoutMs?: number },
  defaultCwd: string,
  signal?: AbortSignal,
  secretEnv?: Readonly<Record<string, string>>,
): Promise<ShellExecResult> {
  assertAborted(signal);
  assertShellCommand(args.command);
  const timeoutMs = resolveShellTimeoutMs(args.timeoutMs);
  const cwd = args.cwd ? resolveTargetPath(args.cwd, defaultCwd) : defaultCwd;
  await assertValidCwd(cwd);
  assertAborted(signal);
  return runShellCommand(args.command, cwd, timeoutMs, signal, secretEnv);
}

import { execFile } from 'node:child_process';
import { mkdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HealthResponseSchema, type HealthResponse } from '@bots/protocol';
import {
  DEFAULT_E2E_HOST,
  resolveE2eConfig,
  type E2eFlags,
} from './config.js';

const execFileAsync = promisify(execFile);

export type DoctorPhase = 'pre-launch' | 'post-launch';
export type DoctorStatus = 'READY' | 'NOT_READY';

export interface PortOwnerInfo {
  readonly listening: boolean;
  readonly pid?: number;
  readonly cwd?: string | null;
  readonly command?: string | null;
}

export interface DoctorCheckResult {
  readonly name: string;
  readonly status: 'pass' | 'fail' | 'warn';
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export interface DoctorReport {
  readonly status: DoctorStatus;
  readonly phase: DoctorPhase;
  readonly timestamp: string;
  readonly worktreeRoot: string;
  readonly worktreeVerified: boolean;
  readonly runId: string;
  readonly target: {
    readonly serverUrl: string;
    readonly webUrl: string;
    readonly isExternalServer: boolean;
    readonly isExternalWeb: boolean;
    readonly health?: HealthResponse;
  };
  readonly flags: E2eFlags;
  readonly checks: readonly DoctorCheckResult[];
  readonly warnings: readonly string[];
  readonly preflightPath?: string;
}

export interface DoctorOptions {
  readonly phase?: DoctorPhase;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly worktreeRoot?: string;
  readonly writeReport?: boolean;
  readonly checkWeb?: boolean;
}

export interface DoctorDeps {
  readonly inspectPort?: (port: number) => Promise<PortOwnerInfo>;
  readonly fetchFn?: typeof globalThis.fetch;
}

function safeRealpath(p: string): string {
  const absolute = resolve(p);
  const trailing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return trailing.length === 0 ? real : join(real, ...trailing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return absolute;
      }
      trailing.push(relative(parent, current));
      current = parent;
    }
  }
}

export function isPathInsideWorktree(
  candidatePath: string | null | undefined,
  worktreeRoot: string,
): boolean {
  if (!candidatePath) {
    return false;
  }
  const realRoot = safeRealpath(worktreeRoot);
  const realCandidate = safeRealpath(candidatePath);
  const rel = relative(realRoot, realCandidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function probeTcpListening(
  host: string,
  port: number,
  timeoutMs = 300,
): Promise<boolean> {
  return await new Promise<boolean>((resolveProbe) => {
    const socket = createConnection({ host, port });
    const done = (listening: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolveProbe(listening);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function readProcessCwd(pid: number): Promise<string | null> {
  if (process.platform === 'linux') {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      // Fall through to lsof.
    }
  }
  try {
    const { stdout } = await execFileAsync(
      'lsof',
      ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'],
      { timeout: 3_000 },
    );
    for (const line of stdout.split('\n')) {
      if (line.startsWith('n')) {
        return line.slice(1).trim() || null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function readProcessCommand(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'comm='], {
      timeout: 3_000,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function defaultInspectPort(port: number): Promise<PortOwnerInfo> {
  try {
    const { stdout } = await execFileAsync(
      'lsof',
      ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'],
      { timeout: 3_000 },
    );
    const pidLine = stdout
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('p'));
    if (pidLine) {
      const pid = Number(pidLine.slice(1));
      if (Number.isInteger(pid) && pid > 0) {
        const [cwd, command] = await Promise.all([
          readProcessCwd(pid),
          readProcessCommand(pid),
        ]);
        return { listening: true, pid, cwd, command };
      }
    }
  } catch {
    // lsof exits 1 when no process matches, or may be unavailable; verify via TCP probe.
  }

  const listening = await probeTcpListening(DEFAULT_E2E_HOST, port);
  return listening ? { listening: true, cwd: null, command: null } : { listening: false };
}

async function checkServerHealth(
  serverUrl: string,
  expectedCommit: string | null,
  fetchFn: typeof globalThis.fetch,
): Promise<{
  readonly health?: HealthResponse;
  readonly checks: readonly DoctorCheckResult[];
}> {
  const checks: DoctorCheckResult[] = [];
  let health: HealthResponse | undefined;

  try {
    const res = await fetchFn(`${serverUrl}/healthz`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      checks.push({
        name: 'server-healthz',
        status: 'fail',
        message: `GET ${serverUrl}/healthz returned HTTP ${res.status}`,
      });
      return { checks };
    }
    const raw: unknown = await res.json();
    const parsed = HealthResponseSchema.safeParse(raw);
    if (!parsed.success || parsed.data.service !== 'bots-server') {
      checks.push({
        name: 'server-healthz',
        status: 'fail',
        message: `GET ${serverUrl}/healthz returned invalid bots-server health payload`,
      });
      return { checks };
    }
    health = parsed.data;
    checks.push({
      name: 'server-healthz',
      status: 'pass',
      message: `Server healthy (storageMode=${health.storageMode ?? 'unknown'}, buildCommit=${health.buildCommit ?? 'unset'})`,
      details: {
        storageMode: health.storageMode ?? null,
        buildCommit: health.buildCommit ?? null,
        devLoginEnabled: health.devLoginEnabled,
      },
    });
  } catch (error) {
    checks.push({
      name: 'server-healthz',
      status: 'fail',
      message: `Failed to reach ${serverUrl}/healthz: ${error instanceof Error ? error.message : String(error)}`,
    });
    return { checks };
  }

  if (expectedCommit) {
    if (health.buildCommit !== expectedCommit) {
      checks.push({
        name: 'server-commit',
        status: 'fail',
        message: `Server buildCommit "${health.buildCommit ?? 'unset'}" does not match expected "${expectedCommit}"`,
      });
    } else {
      checks.push({
        name: 'server-commit',
        status: 'pass',
        message: `Server buildCommit matches expected "${expectedCommit}"`,
      });
    }
  }

  return { health, checks };
}

async function checkWebReachable(
  webUrl: string,
  fetchFn: typeof globalThis.fetch,
): Promise<DoctorCheckResult> {
  try {
    const res = await fetchFn(webUrl, {
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status >= 200 && res.status < 400) {
      return {
        name: 'web-reachable',
        status: 'pass',
        message: `Web origin ${webUrl} responded with HTTP ${res.status}`,
      };
    }
    return {
      name: 'web-reachable',
      status: 'fail',
      message: `Web origin ${webUrl} returned HTTP ${res.status}`,
    };
  } catch (error) {
    return {
      name: 'web-reachable',
      status: 'fail',
      message: `Failed to reach web origin ${webUrl}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function evaluateLocalPort(
  name: string,
  port: number,
  phase: DoctorPhase,
  owner: PortOwnerInfo,
  worktreeRoot: string,
): DoctorCheckResult {
  const details = {
    port,
    listening: owner.listening,
    pid: owner.pid ?? null,
    cwd: owner.cwd ?? null,
    command: owner.command ?? null,
  };

  if (phase === 'pre-launch') {
    if (!owner.listening) {
      return {
        name,
        status: 'pass',
        message: `Port ${port} is free and ready for isolated launch`,
        details,
      };
    }
    const inWorktree = isPathInsideWorktree(owner.cwd, worktreeRoot);
    const ownerDesc = `PID ${owner.pid ?? 'unknown'} (cwd: ${owner.cwd ?? 'unknown'}, ${inWorktree ? 'inside current worktree' : 'outside current worktree'})`;
    return {
      name,
      status: 'fail',
      message: `Port ${port} is already occupied by ${ownerDesc}; stop the conflicting process before running E2E`,
      details: { ...details, inWorktree },
    };
  }

  if (!owner.listening) {
    return {
      name,
      status: 'fail',
      message: `Expected local process on port ${port}, but nothing is listening`,
      details,
    };
  }

  const inWorktree = isPathInsideWorktree(owner.cwd, worktreeRoot);
  if (!inWorktree) {
    return {
      name,
      status: 'fail',
      message: `Port ${port} is owned by PID ${owner.pid ?? 'unknown'} with cwd "${owner.cwd ?? 'unknown'}" outside current worktree "${worktreeRoot}"`,
      details: { ...details, inWorktree },
    };
  }

  return {
    name,
    status: 'pass',
    message: `Port ${port} owned by PID ${owner.pid ?? 'unknown'} inside current worktree`,
    details: { ...details, inWorktree },
  };
}

export async function runDoctor(
  options: DoctorOptions = {},
  deps: DoctorDeps = {},
): Promise<DoctorReport> {
  const phase = options.phase ?? 'pre-launch';
  const checkWeb = options.checkWeb ?? true;
  const config = resolveE2eConfig(options.env, options.worktreeRoot);
  const inspectPort = deps.inspectPort ?? defaultInspectPort;
  const fetchFn = deps.fetchFn ?? globalThis.fetch;

  const checks: DoctorCheckResult[] = [];
  const warnings: string[] = [];
  let health: HealthResponse | undefined;

  const usesExternalTarget = config.isExternalServer || config.isExternalWeb;
  if (usesExternalTarget) {
    warnings.push(
      'External E2E target configured (E2E_SERVER_URL/E2E_WEB_URL); passing tests do not verify current worktree code.',
    );
  }

  if (config.flags.live) {
    warnings.push('E2E_LIVE=1 is enabled; @live tests may call real external LLM providers.');
  }
  if (config.flags.explore) {
    warnings.push('E2E_EXPLORE=1 is enabled; exploratory projects are included.');
  }

  checks.push({
    name: 'opt-in-flags',
    status: 'pass',
    message: `Flags: live=${config.flags.live}, explore=${config.flags.explore}`,
    details: { ...config.flags },
  });

  if (!config.isExternalServer) {
    const owner = await inspectPort(config.serverPort);
    checks.push(
      evaluateLocalPort('server-port', config.serverPort, phase, owner, config.worktreeRoot),
    );
    if (phase === 'post-launch') {
      const serverCheck = await checkServerHealth(
        config.serverUrl,
        config.expectedCommit,
        fetchFn,
      );
      health = serverCheck.health;
      checks.push(...serverCheck.checks);
    }
  } else {
    const serverCheck = await checkServerHealth(
      config.serverUrl,
      config.expectedCommit,
      fetchFn,
    );
    health = serverCheck.health;
    checks.push(...serverCheck.checks);
  }

  if (checkWeb) {
    if (!config.isExternalWeb) {
      const owner = await inspectPort(config.webPort);
      checks.push(
        evaluateLocalPort('web-port', config.webPort, phase, owner, config.worktreeRoot),
      );
      if (phase === 'post-launch') {
        checks.push(await checkWebReachable(config.webUrl, fetchFn));
      }
    } else {
      checks.push(await checkWebReachable(config.webUrl, fetchFn));
    }
  }

  const hasFailures = checks.some((c) => c.status === 'fail');
  const status: DoctorStatus = hasFailures ? 'NOT_READY' : 'READY';

  let preflightPath: string | undefined;
  const reportBase: Omit<DoctorReport, 'preflightPath'> = {
    status,
    phase,
    timestamp: new Date().toISOString(),
    worktreeRoot: config.worktreeRoot,
    worktreeVerified: !usesExternalTarget,
    runId: config.runId,
    target: {
      serverUrl: config.serverUrl,
      webUrl: config.webUrl,
      isExternalServer: config.isExternalServer,
      isExternalWeb: config.isExternalWeb,
      ...(health ? { health } : {}),
    },
    flags: config.flags,
    checks,
    warnings,
  };

  if (options.writeReport !== false) {
    mkdirSync(config.artifactsDir, { recursive: true });
    preflightPath = join(config.artifactsDir, 'preflight.json');
    writeFileSync(
      preflightPath,
      `${JSON.stringify({ ...reportBase, preflightPath }, null, 2)}\n`,
      'utf8',
    );
  }

  return preflightPath ? { ...reportBase, preflightPath } : reportBase;
}

export function formatDoctorSummary(report: DoctorReport): string {
  const lines = [
    `[e2e:doctor] status=${report.status} phase=${report.phase} worktreeVerified=${report.worktreeVerified}`,
    `[e2e:doctor] target server=${report.target.serverUrl} web=${report.target.webUrl}`,
  ];
  for (const check of report.checks) {
    lines.push(`  - [${check.status.toUpperCase()}] ${check.name}: ${check.message}`);
  }
  for (const warning of report.warnings) {
    lines.push(`  ! [WARN] ${warning}`);
  }
  if (report.preflightPath) {
    lines.push(`[e2e:doctor] report=${report.preflightPath}`);
  }
  return lines.join('\n');
}

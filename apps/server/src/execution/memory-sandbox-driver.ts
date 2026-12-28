import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  ExecutionTargetError,
  type SandboxCommandOptions,
  type SandboxCommandResult,
  type SandboxDriver,
  type SandboxFileEntry,
  type SandboxInstance,
} from './types.js';

export type InMemoryCommandHandler = (
  command: string,
  options: SandboxCommandOptions,
  instance: InMemorySandboxInstance,
) => Promise<SandboxCommandResult> | SandboxCommandResult;

export class InMemorySandboxInstance implements SandboxInstance {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>(['/', '/home', '/home/user', '/home/user/workspace']);
  readonly executedCommands: Array<{
    command: string;
    cwd: string;
    envs?: Record<string, string>;
  }> = [];
  killed = false;
  paused = false;
  expired = false;

  constructor(
    readonly sandboxId: string,
    private readonly commandHandler?: InMemoryCommandHandler,
    private readonly onPause?: () => void,
  ) {}

  private assertOperational(): void {
    if (this.expired || this.killed) {
      throw new ExecutionTargetError(
        'SANDBOX_EXPIRED',
        `Sandbox ${this.sandboxId} has expired or been destroyed`,
      );
    }
    if (this.paused) {
      throw new ExecutionTargetError(
        'SANDBOX_UNAVAILABLE',
        `Sandbox ${this.sandboxId} is paused and must be reconnected before use`,
      );
    }
  }

  async runCommand(
    command: string,
    options: SandboxCommandOptions,
  ): Promise<SandboxCommandResult> {
    this.assertOperational();
    const hasEnvs = Boolean(
      options.envs && Object.keys(options.envs).length > 0,
    );
    this.executedCommands.push({
      command,
      cwd: options.cwd,
      ...(hasEnvs ? { envs: { ...options.envs } } : {}),
    });

    if (this.commandHandler) {
      return this.commandHandler(command, options, this);
    }

    // Built-in deterministic command simulation for tests
    const trimmed = command.trim();

    if (trimmed.startsWith('sleep ')) {
      const seconds = Number(trimmed.slice(6).trim());
      const sleepMs = Number.isFinite(seconds) ? seconds * 1000 : 1000;
      if (sleepMs > options.timeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, options.timeoutMs + 5));
        throw new ExecutionTargetError(
          'TIMEOUT',
          `Command timed out after ${options.timeoutMs}ms`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
      return { exitCode: 0, stdout: '', stderr: '' };
    }

    if (trimmed === 'pwd') {
      return { exitCode: 0, stdout: `${options.cwd}\n`, stderr: '' };
    }

    if (trimmed.startsWith('echo ')) {
      const rawArg = trimmed.slice(5);
      const singleQuoted =
        rawArg.startsWith("'") && rawArg.endsWith("'") && rawArg.length >= 2;
      const unquoted = singleQuoted
        ? rawArg.slice(1, -1)
        : rawArg.replace(/^"|"$/g, '');
      const body =
        !singleQuoted && options.envs
          ? unquoted.replace(
              /\$\{([A-Z][A-Z0-9_]*)\}|\$([A-Z][A-Z0-9_]*)/g,
              (match, braced: string | undefined, bare: string | undefined) => {
                const key = braced ?? bare ?? '';
                return Object.prototype.hasOwnProperty.call(options.envs, key)
                  ? (options.envs![key] ?? '')
                  : match;
              },
            )
          : unquoted;
      return { exitCode: 0, stdout: `${body}\n`, stderr: '' };
    }

    if (trimmed.startsWith('cat ')) {
      const rawTarget = trimmed.slice(4).trim();
      const resolved = path.posix.resolve(options.cwd, rawTarget);
      const content = this.files.get(resolved);
      if (content === undefined) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `cat: ${rawTarget}: No such file or directory\n`,
        };
      }
      return { exitCode: 0, stdout: content, stderr: '' };
    }

    if (trimmed.startsWith('mkdir -p ')) {
      const rawTarget = trimmed.slice(9).trim();
      const resolved = path.posix.resolve(options.cwd, rawTarget);
      await this.makeDir(resolved);
      return { exitCode: 0, stdout: '', stderr: '' };
    }

    if (trimmed.startsWith('ls')) {
      const arg = trimmed.slice(2).trim();
      const target = arg ? path.posix.resolve(options.cwd, arg) : options.cwd;
      const entries = await this.listEntries(target);
      return {
        exitCode: 0,
        stdout: entries.map((e) => e.name).join('\n') + (entries.length ? '\n' : ''),
        stderr: '',
      };
    }

    return {
      exitCode: 0,
      stdout: `executed:${trimmed}\n`,
      stderr: '',
    };
  }

  async readFileText(filePath: string): Promise<string> {
    this.assertOperational();
    const normalized = path.posix.resolve(filePath);
    const content = this.files.get(normalized);
    if (content === undefined) {
      throw new ExecutionTargetError('NOT_FOUND', `File not found: ${normalized}`);
    }
    return content;
  }

  async writeFileText(filePath: string, content: string): Promise<void> {
    this.assertOperational();
    const normalized = path.posix.resolve(filePath);
    await this.makeDir(path.posix.dirname(normalized));
    this.files.set(normalized, content);
  }

  async makeDir(dirPath: string): Promise<void> {
    this.assertOperational();
    const normalized = path.posix.resolve(dirPath);
    const parts = normalized.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current += `/${part}`;
      this.dirs.add(current);
    }
  }

  async listEntries(dirPath: string): Promise<SandboxFileEntry[]> {
    this.assertOperational();
    const normalized = path.posix.resolve(dirPath);
    if (!this.dirs.has(normalized)) {
      throw new ExecutionTargetError(
        'NOT_FOUND',
        `Directory not found: ${normalized}`,
      );
    }

    const entries = new Map<string, SandboxFileEntry>();
    const prefix = normalized === '/' ? '/' : `${normalized}/`;

    for (const dir of this.dirs) {
      if (!dir.startsWith(prefix) || dir === normalized) continue;
      const rest = dir.slice(prefix.length);
      if (!rest.includes('/')) {
        entries.set(rest, { name: rest, path: dir, type: 'dir' });
      }
    }

    for (const [filePath, content] of this.files.entries()) {
      if (!filePath.startsWith(prefix)) continue;
      const rest = filePath.slice(prefix.length);
      if (!rest.includes('/')) {
        entries.set(rest, {
          name: rest,
          path: filePath,
          type: 'file',
          size: Buffer.byteLength(content, 'utf8'),
        });
      }
    }

    return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async exists(targetPath: string): Promise<boolean> {
    this.assertOperational();
    const normalized = path.posix.resolve(targetPath);
    return this.files.has(normalized) || this.dirs.has(normalized);
  }

  async pause(): Promise<void> {
    if (this.expired || this.killed) {
      throw new ExecutionTargetError(
        'SANDBOX_EXPIRED',
        `Sandbox ${this.sandboxId} has expired or been destroyed`,
      );
    }
    if (!this.paused) {
      this.paused = true;
      this.onPause?.();
    }
  }

  async kill(): Promise<void> {
    this.killed = true;
  }
}

export class InMemoryCloudSandboxDriver implements SandboxDriver {
  createdCount = 0;
  connectCount = 0;
  pauseCount = 0;
  private readonly instances = new Map<string, InMemorySandboxInstance>();
  private commandHandler?: InMemoryCommandHandler;
  private createDelayMs = 0;

  setCommandHandler(handler: InMemoryCommandHandler | undefined): void {
    this.commandHandler = handler;
  }

  setCreateDelayMs(delayMs: number): void {
    this.createDelayMs = delayMs;
  }

  getInstance(sandboxId: string): InMemorySandboxInstance | undefined {
    return this.instances.get(sandboxId);
  }

  expireSandbox(sandboxId: string): boolean {
    const existing = this.instances.get(sandboxId);
    if (!existing) {
      return false;
    }
    existing.expired = true;
    return true;
  }

  async createSandbox(): Promise<SandboxInstance> {
    if (this.createDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.createDelayMs));
    }
    this.createdCount += 1;
    const sandboxId = `mem-sbx-${randomUUID().slice(0, 8)}`;
    const instance = new InMemorySandboxInstance(
      sandboxId,
      this.commandHandler,
      () => {
        this.pauseCount += 1;
      },
    );
    this.instances.set(sandboxId, instance);
    return instance;
  }

  async connectSandbox(sandboxId: string): Promise<SandboxInstance> {
    this.connectCount += 1;
    const existing = this.instances.get(sandboxId);
    if (!existing || existing.killed || existing.expired) {
      throw new ExecutionTargetError(
        'SANDBOX_EXPIRED',
        `Sandbox not found or expired: ${sandboxId}`,
      );
    }
    existing.paused = false;
    return existing;
  }
}

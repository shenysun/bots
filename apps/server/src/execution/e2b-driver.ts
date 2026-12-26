import { DEFAULT_SANDBOX_DENY_OUT_CIDRS } from '@bots/protocol';
import {
  CommandExitError,
  FileNotFoundError,
  FileType,
  Sandbox,
  SandboxNotFoundError,
  SandboxNotRunningError,
  SandboxUnreachableError,
  TimeoutError,
  type SandboxNetworkOpts,
  type SandboxNetworkUpdate,
} from 'e2b';
import {
  ExecutionTargetError,
  type SandboxCommandOptions,
  type SandboxCommandResult,
  type SandboxDriver,
  type SandboxFileEntry,
  type SandboxInstance,
  type SandboxStreamingCommandHandle,
  type SandboxStreamingCommandOptions,
} from './types.js';

export interface E2bSandboxDriverOptions {
  apiKey?: string;
  template?: string;
  defaultTimeoutMs?: number;
}

// Single owner of E2B sandbox network config: updateNetwork replaces all egress fields atomically.
function buildSandboxNetworkConfig(): SandboxNetworkOpts & SandboxNetworkUpdate {
  return {
    denyOut: [...DEFAULT_SANDBOX_DENY_OUT_CIDRS],
  };
}

function isSandboxExpiredError(err: unknown): boolean {
  return (
    err instanceof SandboxNotFoundError ||
    err instanceof SandboxNotRunningError ||
    err instanceof SandboxUnreachableError
  );
}

function mapE2bOperationError(
  err: unknown,
  fallbackMessage: string,
): ExecutionTargetError {
  if (err instanceof FileNotFoundError) {
    return new ExecutionTargetError('NOT_FOUND', err.message || fallbackMessage);
  }
  if (isSandboxExpiredError(err)) {
    return new ExecutionTargetError(
      'SANDBOX_EXPIRED',
      err instanceof Error ? err.message : fallbackMessage,
    );
  }
  return new ExecutionTargetError(
    'EXECUTION_ERROR',
    err instanceof Error ? err.message : fallbackMessage,
  );
}

class E2bSandboxInstance implements SandboxInstance {
  constructor(private readonly sandbox: Sandbox) {}

  get sandboxId(): string {
    return this.sandbox.sandboxId;
  }

  async runCommand(
    command: string,
    options: SandboxCommandOptions,
  ): Promise<SandboxCommandResult> {
    try {
      const hasEnvs = Boolean(
        options.envs && Object.keys(options.envs).length > 0,
      );
      const result = await this.sandbox.commands.run(command, {
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        ...(hasEnvs ? { envs: { ...options.envs } } : {}),
      });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    } catch (err) {
      if (err instanceof CommandExitError) {
        return {
          exitCode: err.exitCode,
          stdout: err.stdout,
          stderr: err.stderr,
        };
      }
      if (isSandboxExpiredError(err)) {
        throw new ExecutionTargetError(
          'SANDBOX_EXPIRED',
          err instanceof Error ? err.message : 'E2B sandbox expired or stopped',
        );
      }
      if (err instanceof TimeoutError) {
        throw new ExecutionTargetError(
          'TIMEOUT',
          `Command timed out after ${options.timeoutMs}ms`,
        );
      }
      throw new ExecutionTargetError(
        'EXECUTION_ERROR',
        err instanceof Error ? err.message : 'E2B command execution failed',
      );
    }
  }

  async startStreamingCommand(
    command: string,
    options: SandboxStreamingCommandOptions,
  ): Promise<SandboxStreamingCommandHandle> {
    try {
      const handle = await this.sandbox.commands.run(command, {
        cwd: options.cwd,
        background: true,
        stdin: true,
        retainOutput: false,
        timeoutMs: options.timeoutMs,
        onStdout: options.onStdout,
        onStderr: options.onStderr,
      });
      const input = this.sandbox.commands.streamInput(handle.pid, {
        timeoutMs: options.timeoutMs,
      });
      return {
        pid: handle.pid,
        sendInput: (data) => input.send(data),
        closeInput: () => input.close(),
        kill: async () => {
          await handle.kill();
        },
        wait: async () => {
          try {
            const result = await handle.wait();
            return { exitCode: result.exitCode, error: result.error };
          } catch (err) {
            if (err instanceof CommandExitError) {
              return { exitCode: err.exitCode, error: err.error };
            }
            throw err;
          }
        },
      };
    } catch (err) {
      if (isSandboxExpiredError(err)) {
        throw new ExecutionTargetError(
          'SANDBOX_EXPIRED',
          err instanceof Error ? err.message : 'E2B sandbox expired or stopped',
        );
      }
      throw new ExecutionTargetError(
        'EXECUTION_ERROR',
        err instanceof Error ? err.message : 'E2B streaming command failed',
      );
    }
  }

  async readFileText(filePath: string): Promise<string> {
    try {
      return await this.sandbox.files.read(filePath, { format: 'text' });
    } catch (err) {
      throw mapE2bOperationError(err, `Failed to read file: ${filePath}`);
    }
  }

  async writeFileText(filePath: string, content: string): Promise<void> {
    try {
      await this.sandbox.files.write(filePath, content);
    } catch (err) {
      throw mapE2bOperationError(err, `Failed to write file: ${filePath}`);
    }
  }

  async makeDir(dirPath: string): Promise<void> {
    try {
      await this.sandbox.files.makeDir(dirPath);
    } catch (err) {
      throw mapE2bOperationError(
        err,
        `Failed to create directory: ${dirPath}`,
      );
    }
  }

  async listEntries(dirPath: string): Promise<SandboxFileEntry[]> {
    try {
      const entries = await this.sandbox.files.list(dirPath);
      return entries.map((entry) => ({
        name: entry.name,
        path: entry.path,
        type: entry.type === FileType.DIR ? 'dir' : 'file',
        size: entry.size,
      }));
    } catch (err) {
      throw mapE2bOperationError(
        err,
        `Failed to list directory: ${dirPath}`,
      );
    }
  }

  async exists(targetPath: string): Promise<boolean> {
    try {
      return await this.sandbox.files.exists(targetPath);
    } catch (err) {
      throw mapE2bOperationError(
        err,
        `Failed to check existence: ${targetPath}`,
      );
    }
  }

  async pause(): Promise<void> {
    try {
      await this.sandbox.pause();
    } catch (err) {
      if (isSandboxExpiredError(err)) {
        throw new ExecutionTargetError(
          'SANDBOX_EXPIRED',
          err instanceof Error
            ? err.message
            : `Sandbox already expired: ${this.sandboxId}`,
        );
      }
      throw new ExecutionTargetError(
        'SANDBOX_UNAVAILABLE',
        err instanceof Error
          ? err.message
          : `Failed to pause sandbox: ${this.sandboxId}`,
      );
    }
  }

  async kill(): Promise<void> {
    await this.sandbox.kill();
  }
}

export class E2bSandboxDriver implements SandboxDriver {
  constructor(private readonly options: E2bSandboxDriverOptions = {}) {}

  private assertApiKey(): string {
    const apiKey = this.options.apiKey ?? process.env.E2B_API_KEY;
    if (!apiKey) {
      throw new ExecutionTargetError(
        'SANDBOX_UNAVAILABLE',
        'E2B_API_KEY is not configured for Cloud Sandbox execution.',
      );
    }
    return apiKey;
  }

  async createSandbox(opts?: {
    template?: string;
    timeoutMs?: number;
  }): Promise<SandboxInstance> {
    const apiKey = this.assertApiKey();
    const template = opts?.template ?? this.options.template;
    const timeoutMs = opts?.timeoutMs ?? this.options.defaultTimeoutMs;
    const sandboxOpts = {
      apiKey,
      network: buildSandboxNetworkConfig(),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };

    const sandbox = template
      ? await Sandbox.create(template, sandboxOpts)
      : await Sandbox.create(sandboxOpts);
    return new E2bSandboxInstance(sandbox);
  }

  async connectSandbox(
    sandboxId: string,
    opts?: { timeoutMs?: number },
  ): Promise<SandboxInstance> {
    const apiKey = this.assertApiKey();
    const timeoutMs = opts?.timeoutMs ?? this.options.defaultTimeoutMs;
    try {
      const sandbox = await Sandbox.connect(sandboxId, {
        apiKey,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      await sandbox.updateNetwork(buildSandboxNetworkConfig());
      return new E2bSandboxInstance(sandbox);
    } catch (err) {
      if (isSandboxExpiredError(err)) {
        throw new ExecutionTargetError(
          'SANDBOX_EXPIRED',
          `Sandbox not found or expired: ${sandboxId}`,
        );
      }
      throw new ExecutionTargetError(
        'SANDBOX_UNAVAILABLE',
        err instanceof Error
          ? err.message
          : `Failed to connect to sandbox: ${sandboxId}`,
      );
    }
  }
}

import {
  CommandExitError,
  FileNotFoundError,
  FileType,
  Sandbox,
  SandboxNotFoundError,
  TimeoutError,
} from 'e2b';
import {
  ExecutionTargetError,
  type SandboxCommandOptions,
  type SandboxCommandResult,
  type SandboxDriver,
  type SandboxFileEntry,
  type SandboxInstance,
} from './types.js';

export interface E2bSandboxDriverOptions {
  apiKey?: string;
  template?: string;
  defaultTimeoutMs?: number;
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
      const result = await this.sandbox.commands.run(command, {
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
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

  async readFileText(filePath: string): Promise<string> {
    try {
      return await this.sandbox.files.read(filePath, { format: 'text' });
    } catch (err) {
      if (err instanceof FileNotFoundError) {
        throw new ExecutionTargetError('NOT_FOUND', `File not found: ${filePath}`);
      }
      throw new ExecutionTargetError(
        'EXECUTION_ERROR',
        err instanceof Error ? err.message : `Failed to read file: ${filePath}`,
      );
    }
  }

  async writeFileText(filePath: string, content: string): Promise<void> {
    try {
      await this.sandbox.files.write(filePath, content);
    } catch (err) {
      throw new ExecutionTargetError(
        'EXECUTION_ERROR',
        err instanceof Error ? err.message : `Failed to write file: ${filePath}`,
      );
    }
  }

  async makeDir(dirPath: string): Promise<void> {
    try {
      await this.sandbox.files.makeDir(dirPath);
    } catch (err) {
      throw new ExecutionTargetError(
        'EXECUTION_ERROR',
        err instanceof Error
          ? err.message
          : `Failed to create directory: ${dirPath}`,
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
      if (err instanceof FileNotFoundError) {
        throw new ExecutionTargetError(
          'NOT_FOUND',
          `Directory not found: ${dirPath}`,
        );
      }
      throw new ExecutionTargetError(
        'EXECUTION_ERROR',
        err instanceof Error
          ? err.message
          : `Failed to list directory: ${dirPath}`,
      );
    }
  }

  async exists(targetPath: string): Promise<boolean> {
    return this.sandbox.files.exists(targetPath);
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
      return new E2bSandboxInstance(sandbox);
    } catch (err) {
      if (err instanceof SandboxNotFoundError) {
        throw new ExecutionTargetError(
          'NOT_FOUND',
          `Sandbox not found: ${sandboxId}`,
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

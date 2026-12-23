import { spawn, type ChildProcess } from 'node:child_process';

export interface ManagedProcessOptions {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly readyUrl: string;
  readonly readyTimeoutMs?: number;
}

export interface ManagedProcess {
  readonly name: string;
  readonly child: ChildProcess;
  stop(): Promise<void>;
}

async function waitForHttpReady(
  url: string,
  timeoutMs: number,
  child: ChildProcess,
  name: string,
  recentOutput: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `[${name}] exited prematurely with code ${child.exitCode}.\n${recentOutput()}`,
      );
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_500) });
      if (res.status >= 200 && res.status < 400) {
        return;
      }
    } catch {
      // Process still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(
    `[${name}] did not become ready at ${url} within ${timeoutMs}ms.\n${recentOutput()}`,
  );
}

export async function startManagedProcess(
  options: ManagedProcessOptions,
): Promise<ManagedProcess> {
  const outputLines: string[] = [];
  const pushOutput = (chunk: Buffer): void => {
    outputLines.push(chunk.toString('utf8'));
    if (outputLines.length > 40) {
      outputLines.shift();
    }
  };

  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', pushOutput);
  child.stderr?.on('data', pushOutput);

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.killed) {
      return;
    }
    await new Promise<void>((resolveStop) => {
      const killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
        resolveStop();
      }, 5_000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolveStop();
      });
      child.kill('SIGTERM');
    });
  };

  try {
    await waitForHttpReady(
      options.readyUrl,
      options.readyTimeoutMs ?? 30_000,
      child,
      options.name,
      () => outputLines.join(''),
    );
  } catch (error) {
    await stop();
    throw error;
  }

  return { name: options.name, child, stop };
}

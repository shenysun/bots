import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sandbox } from 'e2b';
import { E2bSandboxDriver } from '../src/execution/e2b-driver.js';
import {
  MAX_SHELL_OUTPUT_BYTES,
  TRUNCATION_MARKER,
} from '../src/execution/guards.js';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import { createBotExecutionTarget } from '../src/execution/sandbox-target-adapter.js';
import type { SandboxInstance } from '../src/execution/types.js';

describe('Cloud Sandbox secret env injection & pre-truncation scrubbing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards envs to E2B sandbox.commands.run and omits envs when none are supplied', async () => {
    const runSpy = vi
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: 'ok\n', stderr: '' });
    const fakeSandbox = {
      sandboxId: 'sbx-env-1',
      updateNetwork: vi.fn().mockResolvedValue(undefined),
      commands: { run: runSpy },
      files: {
        makeDir: vi.fn().mockResolvedValue(undefined),
        read: vi.fn().mockResolvedValue(''),
        write: vi.fn().mockResolvedValue(undefined),
        list: vi.fn().mockResolvedValue([]),
        exists: vi.fn().mockResolvedValue(true),
      },
      pause: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(true),
    };
    vi.spyOn(Sandbox, 'create').mockResolvedValue(
      fakeSandbox as unknown as Sandbox,
    );

    const driver = new E2bSandboxDriver({ apiKey: 'test-e2b-key' });
    const instance = await driver.createSandbox();

    await instance.runCommand('echo plain', {
      cwd: '/home/user/workspace/bots/b1',
      timeoutMs: 10_000,
    });
    expect(runSpy).toHaveBeenNthCalledWith(1, 'echo plain', {
      cwd: '/home/user/workspace/bots/b1',
      timeoutMs: 10_000,
    });

    await instance.runCommand('echo $API_TOKEN', {
      cwd: '/home/user/workspace/bots/b1',
      timeoutMs: 10_000,
      envs: { API_TOKEN: 'sec_test_e2b_value_9988' },
    });
    expect(runSpy).toHaveBeenNthCalledWith(2, 'echo $API_TOKEN', {
      cwd: '/home/user/workspace/bots/b1',
      timeoutMs: 10_000,
      envs: { API_TOKEN: 'sec_test_e2b_value_9988' },
    });
  });

  it('records envs and expands $VAR / ${VAR} in InMemoryCloudSandboxDriver', async () => {
    const driver = new InMemoryCloudSandboxDriver();
    const instance = await driver.createSandbox();
    const memInstance = driver.getInstance(instance.sandboxId)!;

    const result = await instance.runCommand('echo "tok=${API_TOKEN}:$OTHER_KEY"', {
      cwd: '/home/user/workspace/bots/b1',
      timeoutMs: 5_000,
      envs: {
        API_TOKEN: 'sec_test_mem_alpha_1122',
        OTHER_KEY: 'sec_test_mem_beta_3344',
      },
    });

    expect(result.stdout).toBe(
      'tok=sec_test_mem_alpha_1122:sec_test_mem_beta_3344\n',
    );
    expect(memInstance.executedCommands).toHaveLength(1);
    expect(memInstance.executedCommands[0]?.envs).toEqual({
      API_TOKEN: 'sec_test_mem_alpha_1122',
      OTHER_KEY: 'sec_test_mem_beta_3344',
    });
  });

  it('scrubs full stdout and stderr BEFORE 64 KiB truncation so straddling secrets leak zero prefix bytes', async () => {
    const secretValue = 'sec_test_boundary_prefix_leak_guard_9876543210';
    const driver = new InMemoryCloudSandboxDriver();
    driver.setCommandHandler((_cmd, options) => {
      const injected = options.envs?.BOUNDARY_TOKEN ?? '';
      // Place the secret so its start is 10 bytes before the exact truncation cut point.
      const cutOffset =
        MAX_SHELL_OUTPUT_BYTES - Buffer.byteLength(TRUNCATION_MARKER, 'utf8');
      const prefix = 'a'.repeat(cutOffset - 10);
      return {
        exitCode: 0,
        stdout: `${prefix}${injected}TAIL_AFTER_BOUNDARY`,
        stderr: `${prefix}${injected}ERR_TAIL`,
      };
    });

    const instance: SandboxInstance = await driver.createSandbox();
    const target = createBotExecutionTarget('bot-1', async (op) => ({
      result: await op(instance, { recreated: false }),
      recreated: false,
    }));

    const result = await target.shell({
      command: 'dump-boundary',
      envs: { BOUNDARY_TOKEN: secretValue },
    });

    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderrTruncated).toBe(true);
    // Neither full secret nor even its 10-byte prefix may survive truncation.
    expect(result.stdout).not.toContain(secretValue);
    expect(result.stdout).not.toContain(secretValue.slice(0, 8));
    expect(result.stderr).not.toContain(secretValue);
    expect(result.stderr).not.toContain(secretValue.slice(0, 8));
    // Pre-truncation scrubbing replaced the secret before slicing at 64 KiB.
    expect(result.stdout).toContain('[REDACTED:');
    expect(result.stderr).toContain('[REDACTED:');
  });

  it('scrubs scrubValues BEFORE 64 KiB truncation even when envs is omitted', async () => {
    const secretValue = 'sec_test_scrubvalues_boundary_55667788';
    const driver = new InMemoryCloudSandboxDriver();
    driver.setCommandHandler(() => {
      const cutOffset =
        MAX_SHELL_OUTPUT_BYTES - Buffer.byteLength(TRUNCATION_MARKER, 'utf8');
      const prefix = 'b'.repeat(cutOffset - 10);
      return {
        exitCode: 0,
        stdout: `${prefix}${secretValue}${'AFTER_BOUNDARY_'.repeat(4)}`,
        stderr: '',
      };
    });

    const instance: SandboxInstance = await driver.createSandbox();
    const target = createBotExecutionTarget('bot-1', async (op) => ({
      result: await op(instance, { recreated: false }),
      recreated: false,
    }));

    const result = await target.shell({
      command: 'cat leaked.txt',
      scrubValues: [{ name: 'MOUNTED_ONLY', value: secretValue }],
    });

    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdout).not.toContain(secretValue);
    expect(result.stdout).not.toContain(secretValue.slice(0, 8));
    expect(result.stdout).toContain('[REDACTED:');
  });
});

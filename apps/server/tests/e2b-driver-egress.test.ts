import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SANDBOX_DENY_OUT_CIDRS,
  type ExecutionTargetStatusCode,
} from '@bots/protocol';
import {
  Sandbox,
  SandboxError,
  SandboxNotFoundError,
  SandboxNotRunningError,
  SandboxUnreachableError,
  TimeoutError,
  type SandboxOpts,
} from 'e2b';
import { CloudSandboxManager } from '../src/execution/cloud-sandbox-manager.js';
import { E2bSandboxDriver } from '../src/execution/e2b-driver.js';
import { ExecutionTargetError } from '../src/execution/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/gateway.js';

interface FakeE2bSandbox {
  sandboxId: string;
  updateNetwork: ReturnType<typeof vi.fn>;
  commands: {
    run: ReturnType<typeof vi.fn>;
  };
  files: {
    makeDir: ReturnType<typeof vi.fn>;
    read: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    list: ReturnType<typeof vi.fn>;
    exists: ReturnType<typeof vi.fn>;
  };
  pause: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
}

function createFakeSandbox(sandboxId: string): FakeE2bSandbox {
  return {
    sandboxId,
    updateNetwork: vi.fn().mockResolvedValue(undefined),
    commands: {
      run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' }),
    },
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
}

describe('E2bSandboxDriver SSRF egress enforcement', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes default IPv4 SSRF denyOut CIDRs (and omits allowOut) to Sandbox.create without template', async () => {
    const fakeSandbox = createFakeSandbox('sbx-created-1');
    const createSpy = vi
      .spyOn(Sandbox, 'create')
      .mockResolvedValue(fakeSandbox as unknown as Sandbox);

    const driver = new E2bSandboxDriver({
      apiKey: 'test-api-key',
      defaultTimeoutMs: 60_000,
    });

    const instance = await driver.createSandbox();
    expect(instance.sandboxId).toBe('sbx-created-1');
    expect(createSpy).toHaveBeenCalledTimes(1);

    const firstCall = createSpy.mock.calls[0];
    expect(firstCall).toHaveLength(1);
    const opts = firstCall?.[0] as unknown as SandboxOpts;
    expect(opts.apiKey).toBe('test-api-key');
    expect(opts.timeoutMs).toBe(60_000);
    expect(opts.network).toEqual({
      denyOut: [...DEFAULT_SANDBOX_DENY_OUT_CIDRS],
    });
    expect(opts.network?.allowOut).toBeUndefined();
    expect(opts.network?.denyOut).not.toBe(DEFAULT_SANDBOX_DENY_OUT_CIDRS);
    expect(opts.network?.denyOut).toEqual(
      expect.arrayContaining([
        '0.0.0.0/8',
        '10.0.0.0/8',
        '100.64.0.0/10',
        '127.0.0.0/8',
        '169.254.0.0/16',
        '172.16.0.0/12',
        '192.168.0.0/16',
      ]),
    );
  });

  it('passes default IPv4 SSRF denyOut CIDRs to Sandbox.create when a template is specified', async () => {
    const fakeSandbox = createFakeSandbox('sbx-created-tpl');
    const createSpy = vi
      .spyOn(Sandbox, 'create')
      .mockResolvedValue(fakeSandbox as unknown as Sandbox);

    const driver = new E2bSandboxDriver({
      apiKey: 'test-api-key',
      template: 'bots-browser-v2',
    });

    const instance = await driver.createSandbox({ timeoutMs: 90_000 });
    expect(instance.sandboxId).toBe('sbx-created-tpl');
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith('bots-browser-v2', {
      apiKey: 'test-api-key',
      timeoutMs: 90_000,
      network: {
        denyOut: [...DEFAULT_SANDBOX_DENY_OUT_CIDRS],
      },
    });
  });

  it('calls sandbox.updateNetwork with default denyOut CIDRs after Sandbox.connect resolves', async () => {
    const fakeSandbox = createFakeSandbox('sbx-existing-1');
    const connectSpy = vi
      .spyOn(Sandbox, 'connect')
      .mockResolvedValue(fakeSandbox as unknown as Sandbox);

    const driver = new E2bSandboxDriver({
      apiKey: 'test-api-key',
      defaultTimeoutMs: 45_000,
    });

    const instance = await driver.connectSandbox('sbx-existing-1');
    expect(instance.sandboxId).toBe('sbx-existing-1');
    expect(connectSpy).toHaveBeenCalledWith('sbx-existing-1', {
      apiKey: 'test-api-key',
      timeoutMs: 45_000,
    });
    expect(fakeSandbox.updateNetwork).toHaveBeenCalledTimes(1);
    expect(fakeSandbox.updateNetwork).toHaveBeenCalledWith({
      denyOut: [...DEFAULT_SANDBOX_DENY_OUT_CIDRS],
    });
  });

  it.each([
    ['SandboxNotFoundError', new SandboxNotFoundError('sandbox not found')],
    ['SandboxNotRunningError', new SandboxNotRunningError('sandbox stopped')],
    ['SandboxUnreachableError', new SandboxUnreachableError('sandbox unreachable')],
  ])(
    'maps %s thrown by updateNetwork during connectSandbox to SANDBOX_EXPIRED',
    async (_label, e2bErr) => {
      const fakeSandbox = createFakeSandbox('sbx-stale-1');
      fakeSandbox.updateNetwork.mockRejectedValue(e2bErr);
      vi.spyOn(Sandbox, 'connect').mockResolvedValue(
        fakeSandbox as unknown as Sandbox,
      );

      const driver = new E2bSandboxDriver({ apiKey: 'test-api-key' });

      await expect(driver.connectSandbox('sbx-stale-1')).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ExecutionTargetError && err.code === 'SANDBOX_EXPIRED',
      );
    },
  );

  it.each([
    ['SandboxError', new SandboxError('network policy rejected')],
    ['TimeoutError', new TimeoutError('updateNetwork timed out')],
    ['generic Error', new Error('control plane 500')],
  ])(
    'fails closed with SANDBOX_UNAVAILABLE when updateNetwork throws non-expired %s',
    async (_label, e2bErr) => {
      const fakeSandbox = createFakeSandbox('sbx-existing-2');
      fakeSandbox.updateNetwork.mockRejectedValue(e2bErr);
      vi.spyOn(Sandbox, 'connect').mockResolvedValue(
        fakeSandbox as unknown as Sandbox,
      );

      const driver = new E2bSandboxDriver({ apiKey: 'test-api-key' });

      await expect(driver.connectSandbox('sbx-existing-2')).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ExecutionTargetError &&
          err.code === 'SANDBOX_UNAVAILABLE' &&
          err.message.includes(e2bErr.message),
      );
    },
  );
});

describe('CloudSandboxManager + E2bSandboxDriver egress lifecycle seam', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('transparently recreates a guarded sandbox when reconnect updateNetwork fails with SANDBOX_EXPIRED', async () => {
    const staleSandbox = createFakeSandbox('sbx-stale-lifecycle');
    staleSandbox.updateNetwork.mockRejectedValue(
      new SandboxNotRunningError('sandbox stopped before network update'),
    );

    const freshSandbox = createFakeSandbox('sbx-fresh-guarded');
    freshSandbox.commands.run.mockResolvedValue({
      exitCode: 0,
      stdout: 'ok\n',
      stderr: '',
    });

    const connectSpy = vi
      .spyOn(Sandbox, 'connect')
      .mockResolvedValue(staleSandbox as unknown as Sandbox);
    const createSpy = vi
      .spyOn(Sandbox, 'create')
      .mockResolvedValue(freshSandbox as unknown as Sandbox);

    const repository = new InMemoryBotsRepository();
    const statuses: ExecutionTargetStatusCode[] = [];
    const manager = new CloudSandboxManager({
      repository,
      driver: new E2bSandboxDriver({
        apiKey: 'test-api-key',
        template: 'bots-browser-v2',
        defaultTimeoutMs: 60_000,
      }),
      registry: new WsConnectionRegistry(),
      sandboxTemplate: 'bots-browser-v2',
      sandboxTimeoutMs: 60_000,
      onStatusChange: (_userId, status) => {
        statuses.push(status.status);
      },
    });

    try {
      await repository.upsertCloudSandbox({
        userId: 'user-1',
        sandboxId: 'sbx-stale-lifecycle',
        workspaceRoot: '/home/user/workspace',
        status: 'sleeping',
      });

      const target = manager.getTargetForBot('user-1', 'bot-1');
      const result = await target.shell({ command: 'echo ok' });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('ok\n');
      expect(connectSpy).toHaveBeenCalledTimes(1);
      expect(staleSandbox.updateNetwork).toHaveBeenCalledTimes(1);
      expect(staleSandbox.commands.run).not.toHaveBeenCalled();

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy).toHaveBeenCalledWith('bots-browser-v2', {
        apiKey: 'test-api-key',
        timeoutMs: 60_000,
        network: {
          denyOut: [...DEFAULT_SANDBOX_DENY_OUT_CIDRS],
        },
      });
      expect(freshSandbox.commands.run).toHaveBeenCalledTimes(1);

      const persisted = await repository.findCloudSandboxByUserId('user-1');
      expect(persisted?.sandboxId).toBe('sbx-fresh-guarded');
      expect(persisted?.status).toBe('ready');
      expect(statuses).toEqual(['waking', 'recreating', 'ready']);
    } finally {
      await manager.dispose();
      await repository.close();
    }
  });

  it('fails closed with SANDBOX_UNAVAILABLE without caching or recreating when reconnect updateNetwork throws a non-expired error', async () => {
    const unguardedSandbox = createFakeSandbox('sbx-unguarded');
    unguardedSandbox.updateNetwork.mockRejectedValue(
      new SandboxError('network control plane unavailable'),
    );

    const connectSpy = vi
      .spyOn(Sandbox, 'connect')
      .mockResolvedValue(unguardedSandbox as unknown as Sandbox);
    const createSpy = vi.spyOn(Sandbox, 'create');

    const repository = new InMemoryBotsRepository();
    const manager = new CloudSandboxManager({
      repository,
      driver: new E2bSandboxDriver({
        apiKey: 'test-api-key',
        defaultTimeoutMs: 60_000,
      }),
      registry: new WsConnectionRegistry(),
      sandboxTimeoutMs: 60_000,
    });

    try {
      await repository.upsertCloudSandbox({
        userId: 'user-2',
        sandboxId: 'sbx-unguarded',
        workspaceRoot: '/home/user/workspace',
        status: 'sleeping',
      });

      const target = manager.getTargetForBot('user-2', 'bot-2');

      await expect(target.shell({ command: 'echo should-not-run' })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ExecutionTargetError &&
          err.code === 'SANDBOX_UNAVAILABLE' &&
          err.message.includes('network control plane unavailable'),
      );

      expect(createSpy).not.toHaveBeenCalled();
      expect(unguardedSandbox.commands.run).not.toHaveBeenCalled();

      // Verify the unguarded instance was not cached: a retry must reconnect and re-attempt updateNetwork.
      await expect(target.shell({ command: 'echo still-blocked' })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ExecutionTargetError &&
          err.code === 'SANDBOX_UNAVAILABLE',
      );
      expect(connectSpy).toHaveBeenCalledTimes(2);
      expect(unguardedSandbox.updateNetwork).toHaveBeenCalledTimes(2);
      expect(unguardedSandbox.commands.run).not.toHaveBeenCalled();
    } finally {
      await manager.dispose();
      await repository.close();
    }
  });
});

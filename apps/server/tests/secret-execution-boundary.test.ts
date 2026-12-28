import { describe, expect, it, vi } from 'vitest';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import { createBotExecutionTarget } from '../src/execution/sandbox-target-adapter.js';
import { createSecretExecutionBoundary } from '../src/execution/secret-execution-boundary.js';
import { TurnTaintTracker } from '../src/execution/turn-taint.js';
import {
  ExecutionTargetError,
  type ExecutionTarget,
  type ShellExecInput,
} from '../src/execution/types.js';
import type { ActiveRun } from '../src/orchestrator/run-state.js';
import type { RunTurnDeps } from '../src/orchestrator/run-turn.js';
import {
  buildCloudSecretApprovalGate,
  type LiveApprovalSink,
} from '../src/orchestrator/run-turn-approvals.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import {
  deriveSecretEncryptionKey,
  encryptSecretValue,
} from '../src/secrets/crypto.js';

const SECRET_KEY = deriveSecretEncryptionKey(
  'test-secret-boundary-root-key-123456',
);

async function setupUserAndBot() {
  const repository = new InMemoryBotsRepository();
  const { user, defaultBot: bot } = await repository.createUserWithDefaultBot({
    email: 'boundary@example.com',
    passwordHash: 'hash',
    displayName: 'Boundary User',
  });
  return { repository, user, bot };
}

describe('SecretExecutionBoundary', () => {
  it('injects mounted secrets on untainted Cloud Sandbox without invoking approval gate and scrubs stdout/stderr', async () => {
    const { repository, user, bot } = await setupUserAndBot();
    const rawSecret = 'sec_test_cloud_untainted_778899';
    const created = await repository.createSecret({
      userId: user.id,
      name: 'API_TOKEN',
      description: 'Test API token',
      encryptedValue: encryptSecretValue(rawSecret, SECRET_KEY),
      targetScope: 'cloud_sandbox',
    });
    await repository.setBotSecrets(bot.id, user.id, [created.id]);

    const driver = new InMemoryCloudSandboxDriver();
    const instance = await driver.createSandbox();
    const memInstance = driver.getInstance(instance.sandboxId)!;
    const baseTarget = createBotExecutionTarget(bot.id, async (op) => ({
      result: await op(instance, { recreated: false }),
      recreated: false,
    }));

    const approvalGate = vi.fn().mockResolvedValue(undefined);
    const boundary = createSecretExecutionBoundary({
      target: baseTarget,
      targetKind: 'cloud_sandbox',
      userId: user.id,
      botId: bot.id,
      repository,
      secretEncryptionKey: SECRET_KEY,
      getTaintSource: () => undefined,
      cloudSecretApprovalGate: approvalGate,
    });

    const result = await boundary.shell({
      command: 'echo "Bearer $API_TOKEN"',
      secrets: ['API_TOKEN'],
    });

    expect(approvalGate).not.toHaveBeenCalled();
    expect(memInstance.executedCommands[0]?.envs).toEqual({
      API_TOKEN: rawSecret,
    });
    expect(result.stdout).toBe('Bearer [REDACTED:API_TOKEN]\n');
    expect(result.stdout).not.toContain(rawSecret);
  });

  it('fails closed on unmounted, missing, or wrong-targetScope secrets without leaking unmounted existence', async () => {
    const { repository, user, bot } = await setupUserAndBot();
    const unmounted = await repository.createSecret({
      userId: user.id,
      name: 'UNMOUNTED_KEY',
      encryptedValue: encryptSecretValue('sec_test_unmounted_1111', SECRET_KEY),
      targetScope: 'both',
    });
    const desktopOnly = await repository.createSecret({
      userId: user.id,
      name: 'DESKTOP_ONLY_KEY',
      encryptedValue: encryptSecretValue('sec_test_desktop_2222', SECRET_KEY),
      targetScope: 'desktop_host',
    });
    await repository.setBotSecrets(bot.id, user.id, [desktopOnly.id]);
    expect(unmounted.id).toBeTruthy();

    const driver = new InMemoryCloudSandboxDriver();
    const instance = await driver.createSandbox();
    const baseTarget = createBotExecutionTarget(bot.id, async (op) => ({
      result: await op(instance, { recreated: false }),
      recreated: false,
    }));

    const boundary = createSecretExecutionBoundary({
      target: baseTarget,
      targetKind: 'cloud_sandbox',
      userId: user.id,
      botId: bot.id,
      repository,
      secretEncryptionKey: SECRET_KEY,
      getTaintSource: () => undefined,
    });

    let unmountedErr: unknown;
    let missingErr: unknown;
    try {
      await boundary.shell({ command: 'echo $UNMOUNTED_KEY', secrets: ['UNMOUNTED_KEY'] });
    } catch (err) {
      unmountedErr = err;
    }
    try {
      await boundary.shell({ command: 'echo $NO_SUCH_KEY', secrets: ['NO_SUCH_KEY'] });
    } catch (err) {
      missingErr = err;
    }

    expect(unmountedErr).toBeInstanceOf(ExecutionTargetError);
    expect((unmountedErr as ExecutionTargetError).code).toBe('VALIDATION_ERROR');
    expect(missingErr).toBeInstanceOf(ExecutionTargetError);
    expect((missingErr as ExecutionTargetError).code).toBe('VALIDATION_ERROR');
    // Same error shape whether unmounted or non-existent so unmounted account secrets are not disclosed.
    expect(
      (unmountedErr as ExecutionTargetError).message.replace('UNMOUNTED_KEY', 'X'),
    ).toBe(
      (missingErr as ExecutionTargetError).message.replace('NO_SUCH_KEY', 'X'),
    );

    await expect(
      boundary.shell({ command: 'echo $DESKTOP_ONLY_KEY', secrets: ['DESKTOP_ONLY_KEY'] }),
    ).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'VALIDATION_ERROR',
    });
  });

  it('scrubs read_file after shell writes secret to disk, search_content, browser results (preserving screenshot base64), and error messages', async () => {
    const { repository, user, bot } = await setupUserAndBot();
    const rawSecret = 'sec_test_disk_and_browser_445566';
    const created = await repository.createSecret({
      userId: user.id,
      name: 'SERVICE_KEY',
      encryptedValue: encryptSecretValue(rawSecret, SECRET_KEY),
      targetScope: 'both',
    });
    await repository.setBotSecrets(bot.id, user.id, [created.id]);

    const driver = new InMemoryCloudSandboxDriver();
    driver.setCommandHandler(async (cmd, options, instance) => {
      if (cmd.startsWith('write-secret')) {
        await instance.writeFileText(
          `/home/user/workspace/bots/${bot.id}/leaked.txt`,
          `token=${options.envs?.SERVICE_KEY ?? ''}\n`,
        );
        return { exitCode: 0, stdout: 'wrote file\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const instance = await driver.createSandbox();
    const sandboxTarget = createBotExecutionTarget(bot.id, async (op) => ({
      result: await op(instance, { recreated: false }),
      recreated: false,
    }));

    const fakeJpegBase64 = 'FAKE_JPEG_BYTES_KEEP_EXACT_' + rawSecret;
    const compositeTarget: ExecutionTarget = {
      ...sandboxTarget,
      browserNavigate: async () => ({
        url: `https://api.example.com/?key=${rawSecret}`,
        title: `Title ${rawSecret}`,
        activeTabId: 'tab-1',
        tabs: [
          {
            tabId: 'tab-1',
            url: `https://api.example.com/?key=${rawSecret}`,
            title: `Tab ${rawSecret}`,
            active: true,
          },
        ],
      }),
      browserSnapshot: async () => ({
        url: `https://api.example.com/?key=${rawSecret}`,
        title: `Snap ${rawSecret}`,
        activeTabId: 'tab-1',
        tabs: [
          {
            tabId: 'tab-1',
            url: `https://api.example.com/?key=${rawSecret}`,
            title: `Tab ${rawSecret}`,
            active: true,
          },
        ],
        snapshot: `heading "${rawSecret}"`,
        truncated: false,
      }),
      browserScreenshot: async () => ({
        url: `https://api.example.com/?key=${rawSecret}`,
        title: `Shot ${rawSecret}`,
        mimeType: 'image/jpeg',
        width: 800,
        height: 600,
        base64: fakeJpegBase64,
      }),
      browserAct: async () => ({
        action: 'click',
        activeTabId: 'tab-1',
        url: `https://api.example.com/?key=${rawSecret}`,
        title: `Act ${rawSecret}`,
      }),
      writeFile: async () => {
        throw new ExecutionTargetError(
          'EXECUTION_ERROR',
          `Write failed near ${rawSecret}`,
        );
      },
    };

    const boundary = createSecretExecutionBoundary({
      target: compositeTarget,
      targetKind: 'cloud_sandbox',
      userId: user.id,
      botId: bot.id,
      repository,
      secretEncryptionKey: SECRET_KEY,
      getTaintSource: () => undefined,
    });

    await boundary.shell({ command: 'write-secret', secrets: ['SERVICE_KEY'] });

    const readRes = await boundary.readFile({ path: 'leaked.txt' });
    expect(readRes.content).toBe('token=[REDACTED:SERVICE_KEY]\n');
    expect(readRes.content).not.toContain(rawSecret);

    const searchRes = await boundary.searchContent({ query: 'token=' });
    expect(searchRes.matches[0]?.text).toBe('token=[REDACTED:SERVICE_KEY]');

    const navRes = await boundary.browserNavigate({ url: 'https://api.example.com/' });
    expect(navRes.url).toBe('https://api.example.com/?key=[REDACTED:SERVICE_KEY]');
    expect(navRes.title).toBe('Title [REDACTED:SERVICE_KEY]');
    expect(navRes.tabs[0]?.url).toBe('https://api.example.com/?key=[REDACTED:SERVICE_KEY]');

    const snapRes = await boundary.browserSnapshot({});
    expect(snapRes.snapshot).toBe('heading "[REDACTED:SERVICE_KEY]"');

    const shotRes = await boundary.browserScreenshot({});
    expect(shotRes.url).toBe('https://api.example.com/?key=[REDACTED:SERVICE_KEY]');
    expect(shotRes.title).toBe('Shot [REDACTED:SERVICE_KEY]');
    expect(shotRes.base64).toBe(fakeJpegBase64);

    const actRes = await boundary.browserAct({ action: 'click', ref: 'e1' });
    expect(actRes.url).toBe('https://api.example.com/?key=[REDACTED:SERVICE_KEY]');

    await expect(
      boundary.writeFile({ path: 'x.txt', content: 'hi' }),
    ).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'EXECUTION_ERROR',
      message: 'Write failed near [REDACTED:SERVICE_KEY]',
    });
  });

  it('passes lazy resolveSecretEnv hook on desktop_host shell and scrubs output defense-in-depth', async () => {
    const { repository, user, bot } = await setupUserAndBot();
    const rawSecret = 'sec_test_desktop_lazy_334455';
    const created = await repository.createSecret({
      userId: user.id,
      name: 'DESKTOP_KEY',
      encryptedValue: encryptSecretValue(rawSecret, SECRET_KEY),
      targetScope: 'desktop_host',
    });
    await repository.setBotSecrets(bot.id, user.id, [created.id]);

    let capturedInput: ShellExecInput | undefined;
    const desktopTarget = {
      shell: vi.fn(async (input: ShellExecInput) => {
        capturedInput = input;
        const resolved = await input.resolveSecretEnv?.();
        return {
          exitCode: 0,
          stdout: `desktop:${resolved?.DESKTOP_KEY ?? ''}\n`,
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          cwd: '/Users/dev',
        };
      }),
    } as unknown as ExecutionTarget;

    const boundary = createSecretExecutionBoundary({
      target: desktopTarget,
      targetKind: 'desktop_host',
      userId: user.id,
      botId: bot.id,
      repository,
      secretEncryptionKey: SECRET_KEY,
      getTaintSource: () => undefined,
    });

    const result = await boundary.shell({
      command: 'echo $DESKTOP_KEY',
      secrets: ['DESKTOP_KEY'],
    });

    expect(capturedInput?.envs).toBeUndefined();
    expect(typeof capturedInput?.resolveSecretEnv).toBe('function');
    expect(capturedInput?.secrets).toEqual(['DESKTOP_KEY']);
    expect(result.stdout).toBe('desktop:[REDACTED:DESKTOP_KEY]\n');
    expect(result.stdout).not.toContain(rawSecret);
  });

  it('requires single-use allow_once approval on a Tainted Turn Cloud Sandbox secret call and rejects allow_for_session', async () => {
    const { repository, user, bot } = await setupUserAndBot();
    const rawSecret = 'sec_test_tainted_cloud_889900';
    const created = await repository.createSecret({
      userId: user.id,
      name: 'CLOUD_KEY',
      encryptedValue: encryptSecretValue(rawSecret, SECRET_KEY),
      targetScope: 'both',
    });
    await repository.setBotSecrets(bot.id, user.id, [created.id]);

    const driver = new InMemoryCloudSandboxDriver();
    const instance = await driver.createSandbox();
    const memInstance = driver.getInstance(instance.sandboxId)!;
    const baseTarget = createBotExecutionTarget(bot.id, async (op) => ({
      result: await op(instance, { recreated: false }),
      recreated: false,
    }));

    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const taintTracker = new TurnTaintTracker();
    taintTracker.markTainted('browser');
    const fakeRun = {
      userId: user.id,
      sessionId: 'sess-tainted',
      runId: 'run-tainted',
      bot,
      taintTracker,
      controller: new AbortController(),
    } as unknown as ActiveRun;
    const deps = {
      approvalCoordinator: coordinator,
      registry: { broadcastToUser: vi.fn(() => 1) },
    } as unknown as RunTurnDeps;
    const sink: LiveApprovalSink = { getToolCalls: () => [], emit: vi.fn() };

    const boundary = createSecretExecutionBoundary({
      target: baseTarget,
      targetKind: 'cloud_sandbox',
      userId: user.id,
      botId: bot.id,
      repository,
      secretEncryptionKey: SECRET_KEY,
      getTaintSource: () => taintTracker.getSource(),
      cloudSecretApprovalGate: buildCloudSecretApprovalGate(fakeRun, deps, sink),
    });

    const pendingCall = boundary.shell({
      command: 'echo $CLOUD_KEY',
      secrets: ['CLOUD_KEY'],
    });

    // Approval must be pending before any command executes in the sandbox.
    const pendingItems = coordinator.listPendingByUser(user.id);
    expect(pendingItems).toHaveLength(1);
    expect(pendingItems[0]?.secretNames).toEqual(['CLOUD_KEY']);
    expect(memInstance.executedCommands).toHaveLength(0);

    // allow_for_session must be rejected for secret-bearing approvals.
    const rejected = coordinator.resolveApproval({
      userId: user.id,
      sessionId: 'sess-tainted',
      runId: 'run-tainted',
      approvalId: pendingItems[0]!.approvalId,
      decision: 'allow_for_session',
    });
    expect(rejected.resolved).toBe(false);
    expect(memInstance.executedCommands).toHaveLength(0);

    // allow_once unblocks execution.
    const allowed = coordinator.resolveApproval({
      userId: user.id,
      sessionId: 'sess-tainted',
      runId: 'run-tainted',
      approvalId: pendingItems[0]!.approvalId,
      decision: 'allow_once',
    });
    expect(allowed.resolved).toBe(true);

    const res = await pendingCall;
    expect(res.stdout).toBe('[REDACTED:CLOUD_KEY]\n');
    expect(res.stdout).not.toContain(rawSecret);
    expect(memInstance.executedCommands).toHaveLength(1);
    coordinator.dispose();
  });

  it('fails closed on post-approval delete, unmount, or scope restriction, and injects rotated value on rotation', async () => {
    const { repository, user, bot } = await setupUserAndBot();
    const initialValue = 'sec_test_initial_v1_112233';
    const rotatedValue = 'sec_test_rotated_v2_445566';

    const createTaintedSetup = async (secretName: string, secretValue: string) => {
      const secret = await repository.createSecret({
        userId: user.id,
        name: secretName,
        encryptedValue: encryptSecretValue(secretValue, SECRET_KEY),
        targetScope: 'both',
      });
      await repository.setBotSecrets(bot.id, user.id, [secret.id]);
      const driver = new InMemoryCloudSandboxDriver();
      const instance = await driver.createSandbox();
      const memInstance = driver.getInstance(instance.sandboxId)!;
      const baseTarget = createBotExecutionTarget(bot.id, async (op) => ({
        result: await op(instance, { recreated: false }),
        recreated: false,
      }));
      const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
      const taintTracker = new TurnTaintTracker();
      taintTracker.markTainted('web');
      const fakeRun = {
        userId: user.id,
        sessionId: `sess-${secretName}`,
        runId: `run-${secretName}`,
        bot,
        taintTracker,
        controller: new AbortController(),
      } as unknown as ActiveRun;
      const deps = {
        approvalCoordinator: coordinator,
        registry: { broadcastToUser: vi.fn(() => 1) },
      } as unknown as RunTurnDeps;
      const sink: LiveApprovalSink = { getToolCalls: () => [], emit: vi.fn() };
      const boundary = createSecretExecutionBoundary({
        target: baseTarget,
        targetKind: 'cloud_sandbox',
        userId: user.id,
        botId: bot.id,
        repository,
        secretEncryptionKey: SECRET_KEY,
        getTaintSource: () => taintTracker.getSource(),
        cloudSecretApprovalGate: buildCloudSecretApprovalGate(fakeRun, deps, sink),
      });
      return { secret, memInstance, coordinator, boundary };
    };

    // 1. Post-approval deletion fails closed
    {
      const { secret, memInstance, coordinator, boundary } =
        await createTaintedSetup('DEL_KEY', initialValue);
      const pending = boundary.shell({ command: 'echo $DEL_KEY', secrets: ['DEL_KEY'] });
      const approval = coordinator.listPendingByUser(user.id)[0]!;
      await repository.deleteSecret(secret.id, user.id);
      coordinator.resolveApproval({
        userId: user.id,
        sessionId: approval.sessionId,
        runId: approval.runId,
        approvalId: approval.approvalId,
        decision: 'allow_once',
      });
      await expect(pending).rejects.toMatchObject({
        name: 'ExecutionTargetError',
        code: 'VALIDATION_ERROR',
      });
      expect(memInstance.executedCommands).toHaveLength(0);
      coordinator.dispose();
    }

    // 2. Post-approval unmount fails closed
    {
      const { memInstance, coordinator, boundary } =
        await createTaintedSetup('UNMOUNT_KEY', initialValue);
      const pending = boundary.shell({
        command: 'echo $UNMOUNT_KEY',
        secrets: ['UNMOUNT_KEY'],
      });
      const approval = coordinator.listPendingByUser(user.id)[0]!;
      await repository.setBotSecrets(bot.id, user.id, []);
      coordinator.resolveApproval({
        userId: user.id,
        sessionId: approval.sessionId,
        runId: approval.runId,
        approvalId: approval.approvalId,
        decision: 'allow_once',
      });
      await expect(pending).rejects.toMatchObject({
        name: 'ExecutionTargetError',
        code: 'VALIDATION_ERROR',
      });
      expect(memInstance.executedCommands).toHaveLength(0);
      coordinator.dispose();
    }

    // 3. Post-approval targetScope restriction fails closed
    {
      const { secret, memInstance, coordinator, boundary } =
        await createTaintedSetup('SCOPE_KEY', initialValue);
      const pending = boundary.shell({
        command: 'echo $SCOPE_KEY',
        secrets: ['SCOPE_KEY'],
      });
      const approval = coordinator.listPendingByUser(user.id)[0]!;
      await repository.updateSecret(secret.id, user.id, {
        targetScope: 'desktop_host',
      });
      coordinator.resolveApproval({
        userId: user.id,
        sessionId: approval.sessionId,
        runId: approval.runId,
        approvalId: approval.approvalId,
        decision: 'allow_once',
      });
      await expect(pending).rejects.toMatchObject({
        name: 'ExecutionTargetError',
        code: 'VALIDATION_ERROR',
      });
      expect(memInstance.executedCommands).toHaveLength(0);
      coordinator.dispose();
    }

    // 4. Post-approval rotation injects the NEW value and scrubs it
    {
      const { secret, memInstance, coordinator, boundary } =
        await createTaintedSetup('ROTATE_KEY', initialValue);
      const pending = boundary.shell({
        command: 'echo $ROTATE_KEY',
        secrets: ['ROTATE_KEY'],
      });
      const approval = coordinator.listPendingByUser(user.id)[0]!;
      await repository.updateSecret(secret.id, user.id, {
        encryptedValue: encryptSecretValue(rotatedValue, SECRET_KEY),
      });
      coordinator.resolveApproval({
        userId: user.id,
        sessionId: approval.sessionId,
        runId: approval.runId,
        approvalId: approval.approvalId,
        decision: 'allow_once',
      });
      const res = await pending;
      expect(memInstance.executedCommands).toHaveLength(1);
      expect(memInstance.executedCommands[0]?.envs).toEqual({
        ROTATE_KEY: rotatedValue,
      });
      expect(res.stdout).toBe('[REDACTED:ROTATE_KEY]\n');
      expect(res.stdout).not.toContain(rotatedValue);
      expect(res.stdout).not.toContain(initialValue);
      coordinator.dispose();
    }
  });
});

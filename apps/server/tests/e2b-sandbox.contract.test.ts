import { afterAll, describe, expect, it } from 'vitest';
import { CloudSandboxManager } from '../src/execution/cloud-sandbox-manager.js';
import { E2bSandboxDriver } from '../src/execution/e2b-driver.js';
import { FakeSandboxClock } from '../src/execution/sandbox-idle-scheduler.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/gateway.js';

const hasE2bContractEnv =
  Boolean(process.env.RUN_E2B_CONTRACT_TESTS) &&
  Boolean(process.env.E2B_API_KEY);

describe.skipIf(!hasE2bContractEnv)(
  'Real E2B Cloud Sandbox Contract Tests',
  () => {
    const repository = new InMemoryBotsRepository();
    const driver = new E2bSandboxDriver({
      apiKey: process.env.E2B_API_KEY,
      template: process.env.E2B_TEMPLATE,
      defaultTimeoutMs: 120_000,
    });
    const registry = new WsConnectionRegistry();
    const manager = new CloudSandboxManager({
      repository,
      driver,
      registry,
      sandboxTemplate: process.env.E2B_TEMPLATE,
      sandboxTimeoutMs: 120_000,
    });

    const userId = 'e2b-contract-user';

    afterAll(async () => {
      const record = await repository.findCloudSandboxByUserId(userId);
      if (record) {
        try {
          const instance = await driver.connectSandbox(record.sandboxId);
          await instance.kill();
        } catch {
          // Best-effort cleanup if sandbox already terminated
        }
      }
      await repository.close();
    });

    it('lazily provisions one real E2B sandbox, isolates per-Bot workspaces, and collaborates via shared directory', async () => {
      const initialStatus = await manager.getExecutionTargetStatus(userId);
      expect(initialStatus.status).toBe('uninitialized');

      const botA = manager.getTargetForBot(userId, 'bot-alpha');
      const botB = manager.getTargetForBot(userId, 'bot-beta');

      const pwdA = await botA.shell({ command: 'pwd' });
      expect(pwdA.exitCode).toBe(0);
      expect(pwdA.stdout.trim()).toBe('/home/user/workspace/bots/bot-alpha');

      const readyStatus = await manager.getExecutionTargetStatus(userId);
      expect(readyStatus.status).toBe('ready');

      await botA.writeFile({
        path: 'note.txt',
        content: 'alpha private note',
      });
      await botA.writeFile({
        path: '/home/user/workspace/shared/handoff.txt',
        content: 'shared artifact v1',
      });

      const sharedFromB = await botB.readFile({ path: '../../shared/handoff.txt' });
      expect(sharedFromB.content).toBe('shared artifact v1');

      await botB.editFile({
        path: '../../shared/handoff.txt',
        oldText: 'v1',
        newText: 'v2',
      });
      const updatedShared = await botA.readFile({
        path: '/home/user/workspace/shared/handoff.txt',
      });
      expect(updatedShared.content).toBe('shared artifact v2');

      const listShared = await botB.listDirectory({ path: '../../shared' });
      expect(listShared.entries.map((e) => e.name)).toContain('handoff.txt');

      const found = await botB.findFiles({
        pattern: '*.txt',
        path: '/home/user/workspace/shared',
      });
      expect(found.files).toContain('/home/user/workspace/shared/handoff.txt');

      const searched = await botA.searchContent({
        query: 'artifact v2',
        path: '/home/user/workspace/shared',
      });
      expect(searched.matches.length).toBeGreaterThan(0);
    }, 60_000);

    it('pauses on idle, wakes up with files preserved, and self-heals when sandbox is killed', async () => {
      const lifecycleRepo = new InMemoryBotsRepository();
      const clock = new FakeSandboxClock();
      const lifecycleManager = new CloudSandboxManager({
        repository: lifecycleRepo,
        driver,
        registry,
        sandboxTemplate: process.env.E2B_TEMPLATE,
        sandboxTimeoutMs: 120_000,
        clock,
        idleTimeoutMs: 10 * 60 * 1000,
      });
      const lifecycleUserId = 'e2b-contract-lifecycle-user';

      try {
        const bot = lifecycleManager.getTargetForBot(lifecycleUserId, 'bot-life');
        await bot.writeFile({
          path: 'persisted.txt',
          content: 'survives-e2b-pause',
        });
        await bot.writeFile({
          path: '/home/user/workspace/shared/shared-persisted.txt',
          content: 'shared-survives-e2b-pause',
        });

        await clock.advanceBy(10 * 60 * 1000);
        await lifecycleManager.waitForIdleTasks();

        const sleepingStatus =
          await lifecycleManager.getExecutionTargetStatus(lifecycleUserId);
        expect(sleepingStatus.status).toBe('sleeping');

        const wokenPrivate = await bot.readFile({ path: 'persisted.txt' });
        expect(wokenPrivate.content).toBe('survives-e2b-pause');
        const wokenShared = await bot.readFile({
          path: '/home/user/workspace/shared/shared-persisted.txt',
        });
        expect(wokenShared.content).toBe('shared-survives-e2b-pause');

        const beforeKill =
          await lifecycleRepo.findCloudSandboxByUserId(lifecycleUserId);
        expect(beforeKill).not.toBeNull();
        const instance = await driver.connectSandbox(beforeKill!.sandboxId);
        await instance.kill();

        // Next operation should transparently recreate a brand new E2B sandbox
        const pwd = await bot.shell({ command: 'pwd' });
        expect(pwd.exitCode).toBe(0);
        expect(pwd.stdout.trim()).toBe('/home/user/workspace/bots/bot-life');

        const afterHeal =
          await lifecycleRepo.findCloudSandboxByUserId(lifecycleUserId);
        expect(afterHeal?.sandboxId).toBeTruthy();
        expect(afterHeal?.sandboxId).not.toBe(beforeKill!.sandboxId);
        expect(afterHeal?.status).toBe('ready');
      } finally {
        const record =
          await lifecycleRepo.findCloudSandboxByUserId(lifecycleUserId);
        if (record) {
          try {
            const inst = await driver.connectSandbox(record.sandboxId);
            await inst.kill();
          } catch {
            // Best-effort cleanup
          }
        }
        await lifecycleManager.dispose();
        await lifecycleRepo.close();
      }
    }, 120_000);

    it('enforces default SSRF denyOut CIDRs on create and reconnect updateNetwork while allowing public HTTPS', async () => {
      const sandbox = await driver.createSandbox({
        template: process.env.E2B_TEMPLATE,
        timeoutMs: 120_000,
      });

      try {
        // Confirms E2B accepts DEFAULT_SANDBOX_DENY_OUT_CIDRS and honors omit-allowOut semantics.
        const publicRes = await sandbox.runCommand(
          'curl -sS -I --max-time 15 https://example.com',
          { cwd: '/home/user', timeoutMs: 20_000 },
        );
        expect(publicRes.exitCode).toBe(0);
        expect(publicRes.stdout).toMatch(/^HTTP\//m);

        const metadataRes = await sandbox.runCommand(
          'curl -sS --connect-timeout 5 --max-time 10 http://169.254.169.254/latest/meta-data/',
          { cwd: '/home/user', timeoutMs: 15_000 },
        );
        expect(metadataRes.exitCode).not.toBe(0);

        const rfc1918Res = await sandbox.runCommand(
          'curl -sS --connect-timeout 5 --max-time 10 http://10.0.0.1/',
          { cwd: '/home/user', timeoutMs: 15_000 },
        );
        expect(rfc1918Res.exitCode).not.toBe(0);

        // Verifies connectSandbox succeeds when enforcing updateNetwork with default denyOut.
        const reconnected = await driver.connectSandbox(sandbox.sandboxId, {
          timeoutMs: 120_000,
        });
        expect(reconnected.sandboxId).toBe(sandbox.sandboxId);

        const metadataAfterReconnect = await reconnected.runCommand(
          'curl -sS --connect-timeout 5 --max-time 10 http://169.254.169.254/latest/meta-data/',
          { cwd: '/home/user', timeoutMs: 15_000 },
        );
        expect(metadataAfterReconnect.exitCode).not.toBe(0);
      } finally {
        await sandbox.kill().catch(() => undefined);
      }
    }, 90_000);
  },
);

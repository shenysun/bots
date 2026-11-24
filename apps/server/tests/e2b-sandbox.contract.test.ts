import { afterAll, describe, expect, it } from 'vitest';
import { CloudSandboxManager } from '../src/execution/cloud-sandbox-manager.js';
import { E2bSandboxDriver } from '../src/execution/e2b-driver.js';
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
  },
);

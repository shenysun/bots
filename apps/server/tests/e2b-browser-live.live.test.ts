import { afterAll, describe, expect, it } from 'vitest';
import { CloudSandboxManager } from '../src/execution/cloud-sandbox-manager.js';
import { E2bSandboxDriver } from '../src/execution/e2b-driver.js';
import { FakeSandboxClock } from '../src/execution/sandbox-idle-scheduler.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/gateway.js';

const hasE2bLiveEnv =
  Boolean(process.env.RUN_E2B_CONTRACT_TESTS) &&
  Boolean(process.env.E2B_API_KEY);

describe.skipIf(!hasE2bLiveEnv)(
  'Real E2B Cloud Browser Live streaming contract (@live)',
  () => {
    const repository = new InMemoryBotsRepository();
    const driver = new E2bSandboxDriver({
      apiKey: process.env.E2B_API_KEY,
      template: process.env.E2B_TEMPLATE,
      defaultTimeoutMs: 180_000,
    });
    const registry = new WsConnectionRegistry();
    const clock = new FakeSandboxClock();
    const idleTimeoutMs = 30_000;
    const manager = new CloudSandboxManager({
      repository,
      driver,
      registry,
      sandboxTemplate: process.env.E2B_TEMPLATE,
      sandboxTimeoutMs: 180_000,
      clock,
      idleTimeoutMs,
    });
    const userId = 'e2b-live-streaming-contract-user';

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
      await manager.dispose();
      await repository.close();
    });

    it('keeps streaming command alive >60s, preserves streamInput(pid) ordering, blocks idle pause, and cleans up on kill/wait', async () => {
      const acquired = await manager.acquireStreamingInstance(userId);
      const startStreamingCommand = acquired.instance.startStreamingCommand;
      expect(typeof startStreamingCommand).toBe('function');

      const echoedSeqs: number[] = [];
      let stdoutBuf = '';

      const handle = await startStreamingCommand!.call(
        acquired.instance,
        `node -e "
          const rl = require('readline').createInterface({ input: process.stdin });
          console.log(JSON.stringify({ type: 'ready' }));
          const t = setInterval(() => console.log(JSON.stringify({ type: 'tick' })), 15000);
          rl.on('line', (line) => {
            const msg = JSON.parse(line);
            if (msg.type === 'seq') console.log(JSON.stringify({ type: 'echo', seq: msg.seq }));
            if (msg.type === 'quit') { clearInterval(t); process.exit(0); }
          });
        "`,
        {
          cwd: '/home/user/workspace',
          timeoutMs: 120_000,
          onStdout: (chunk) => {
            stdoutBuf += chunk;
            let nl = stdoutBuf.indexOf('\n');
            while (nl !== -1) {
              const line = stdoutBuf.slice(0, nl).trim();
              stdoutBuf = stdoutBuf.slice(nl + 1);
              if (line) {
                const parsed = JSON.parse(line) as { type: string; seq?: number };
                if (parsed.type === 'echo' && typeof parsed.seq === 'number') {
                  echoedSeqs.push(parsed.seq);
                }
              }
              nl = stdoutBuf.indexOf('\n');
            }
          },
        },
      );

      try {
        // 1. Streaming lease must block idle pause while active.
        await clock.advanceBy(idleTimeoutMs * 2);
        await manager.waitForIdleTasks();
        const duringStream = await manager.getExecutionTargetStatus(userId);
        expect(duringStream.status).toBe('ready');

        // 2. Verify ordered commands.streamInput(pid) delivery.
        const expected = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
        for (const seq of expected) {
          await handle.sendInput(`${JSON.stringify({ type: 'seq', seq })}\n`);
        }

        // 3. Keep the streaming command alive past 60s without timeout/drop.
        await new Promise((resolve) => setTimeout(resolve, 62_000));
        await handle.sendInput(`${JSON.stringify({ type: 'seq', seq: 10 })}\n`);
        await new Promise((resolve) => setTimeout(resolve, 2_000));

        expect(echoedSeqs).toEqual([...expected, 10]);

        // 4. Verify kill/wait cleanup terminates cleanly.
        await handle.kill();
        const exit = await handle.wait();
        expect(typeof exit.exitCode).toBe('number');
      } finally {
        await acquired.release();
      }

      // 5. After release(), idle pause is no longer blocked.
      await clock.advanceBy(idleTimeoutMs * 2);
      await manager.waitForIdleTasks();
      const afterRelease = await manager.getExecutionTargetStatus(userId);
      expect(afterRelease.status).toBe('sleeping');
    }, 150_000);
  },
);

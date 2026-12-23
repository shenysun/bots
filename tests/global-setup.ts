import {
  DEFAULT_E2E_HOST,
  E2E_PACKAGE_ROOT,
  ensureRunId,
  getWorktreeHeadCommit,
  resolveE2eConfig,
} from './kit/config.js';
import { formatDoctorSummary, runDoctor } from './kit/doctor.js';
import {
  startManagedProcess,
  type ManagedProcess,
} from './kit/process-manager.js';

export default async function globalSetup(): Promise<() => Promise<void>> {
  ensureRunId();
  const config = resolveE2eConfig();

  const preflight = await runDoctor({ phase: 'pre-launch' });
  process.stdout.write(`${formatDoctorSummary(preflight)}\n`);
  if (preflight.status !== 'READY') {
    throw new Error(
      `E2E preflight failed (${preflight.status}). Aborting with zero tests executed. See ${preflight.preflightPath ?? 'doctor output'}.`,
    );
  }

  const managed: ManagedProcess[] = [];
  const stopAll = async (): Promise<void> => {
    for (const proc of [...managed].reverse()) {
      await proc.stop();
    }
  };

  try {
    const headCommit = getWorktreeHeadCommit(config.worktreeRoot);

    if (!config.isExternalServer) {
      const serverProc = await startManagedProcess({
        name: 'e2e:server',
        command: 'pnpm',
        args: ['exec', 'tsx', 'kit/server-launcher.ts'],
        cwd: E2E_PACKAGE_ROOT,
        env: {
          ...process.env,
          HOST: DEFAULT_E2E_HOST,
          PORT: String(config.serverPort),
          ...(headCommit ? { BOTS_BUILD_COMMIT: headCommit } : {}),
        },
        readyUrl: `${config.serverUrl}/healthz`,
      });
      managed.push(serverProc);
    }

    if (!config.isExternalWeb) {
      const webProc = await startManagedProcess({
        name: 'e2e:web',
        command: 'pnpm',
        args: [
          '--filter',
          '@bots/web',
          'exec',
          'vite',
          '--host',
          DEFAULT_E2E_HOST,
          '--port',
          String(config.webPort),
          '--strictPort',
        ],
        cwd: config.worktreeRoot,
        env: {
          ...process.env,
          BOTS_API_PROXY_TARGET: config.serverUrl,
        },
        readyUrl: config.webUrl,
      });
      managed.push(webProc);
    }

    const postflight = await runDoctor({
      phase: 'post-launch',
      env: {
        ...process.env,
        ...(headCommit && !config.isExternalServer && !config.expectedCommit
          ? { E2E_EXPECTED_COMMIT: headCommit }
          : {}),
      },
    });
    process.stdout.write(`${formatDoctorSummary(postflight)}\n`);
    if (postflight.status !== 'READY') {
      throw new Error(
        `E2E post-launch verification failed (${postflight.status}). Aborting with zero tests executed. See ${postflight.preflightPath ?? 'doctor output'}.`,
      );
    }
  } catch (error) {
    await stopAll();
    throw error;
  }

  return stopAll;
}

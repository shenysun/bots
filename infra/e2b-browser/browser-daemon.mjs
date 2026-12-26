#!/usr/bin/env node
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import {
  createBrowserDaemonHandler,
  createBrowserDaemonServer,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_TABS,
  DEFAULT_PROFILE_DIR,
} from './browser-core.mjs';
import { createEgressGuardProxy } from './egress-guard.mjs';

const socketPath =
  process.env.BOTS_BROWSER_SOCKET?.trim() || '/tmp/bots-browser-daemon.sock';
const profileDir =
  process.env.BOTS_BROWSER_PROFILE_DIR?.trim() || DEFAULT_PROFILE_DIR;
const idleTimeoutMs = Number(
  process.env.BOTS_BROWSER_IDLE_TIMEOUT_MS ?? DEFAULT_IDLE_TIMEOUT_MS,
);

mkdirSync(profileDir, { recursive: true });
mkdirSync(path.dirname(socketPath), { recursive: true });
try {
  rmSync(socketPath, { force: true });
} catch {
  // Ignore if socket does not exist.
}

const handler = createBrowserDaemonHandler({
  profileDir,
  maxTabs: DEFAULT_MAX_TABS,
  idleTimeoutMs:
    Number.isFinite(idleTimeoutMs) && idleTimeoutMs >= 0
      ? idleTimeoutMs
      : DEFAULT_IDLE_TIMEOUT_MS,
  createGuardProxy: createEgressGuardProxy,
  launchPersistentContext: (dir, opts) =>
    chromium.launchPersistentContext(dir, {
      ...opts,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    }),
});

const server = createBrowserDaemonServer(handler);

async function shutdown(signal) {
  server.close();
  await handler.dispose().catch(() => undefined);
  try {
    rmSync(socketPath, { force: true });
  } catch {
    // Ignore cleanup errors.
  }
  process.exit(signal === 'SIGTERM' || signal === 'SIGINT' ? 0 : 1);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

server.listen(socketPath, () => {
  process.stderr.write(
    `[bots-browser-daemon] listening on ${socketPath} (profile: ${profileDir})\n`,
  );
});

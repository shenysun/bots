import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConnectionReadyPayloadSchema } from '@bots/protocol';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { WsTicketStore } from '../src/auth/ws-ticket-store.js';
import { parseServerEnv } from '../src/config/env.js';
import { writeModelTierStartupWarnings } from '../src/orchestrator/model-tiers.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import { registerWsGateway } from '../src/ws/gateway.js';
import { MachineCallCoordinator } from '../src/ws/machine-call-coordinator.js';
import { MachineRegistry } from '../src/ws/machine-registry.js';

async function loginCookie(baseUrl: string, email: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/dev-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, displayName: email }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie');
  expect(setCookie).toBeTruthy();
  return setCookie!.split(';')[0]!;
}

async function waitForConnectionReadyRaw(
  baseUrl: string,
  cookieHeader: string,
): Promise<{ raw: string; payload: Record<string, unknown> }> {
  const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: { cookie: cookieHeader },
  });
  expect(ticketRes.status).toBe(200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/ws?ticket=${encodeURIComponent(ticket)}`;

  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.once('error', reject);
    ws.once('message', (data) => {
      const raw = data.toString('utf8');
      const frame = JSON.parse(raw) as {
        type: string;
        event: string;
        payload: Record<string, unknown>;
      };
      expect(frame.type).toBe('event');
      expect(frame.event).toBe('connection.ready');
      ws.close();
      resolve({ raw, payload: frame.payload });
    });
  });
}

describe('Primary Seam: buildServer preflight & /ws connection.ready modelTierStatuses', () => {
  let ctx: BotsServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.app.close();
      ctx = null;
    }
  });

  async function startServer(
    envOverrides: Record<string, string | undefined> = {},
  ): Promise<{ baseUrl: string; ctx: BotsServerContext }> {
    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-0123456789',
      ENABLE_DEV_LOGIN: 'true',
      ...envOverrides,
    });
    ctx = await buildServer({
      env,
      repository: new InMemoryBotsRepository(),
      disableChannelStartup: true,
      disableDigestStartup: true,
    });
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = ctx.app.server.address() as AddressInfo;
    return { baseUrl: `http://127.0.0.1:${addr.port}`, ctx };
  }

  it('exposes modelTierPreflight on BotsServerContext and projects modelTierStatuses on connection.ready without raw model IDs', async () => {
    const { baseUrl, ctx: server } = await startServer({
      BOTS_LLM_MODEL: 'claude-sonnet-4-6',
      BOTS_LLM_TIER_FAST: 'o1-mini',
      BOTS_LLM_TIER_DEEP: 'text-embedding-3-large',
    });

    expect(server.modelTierPreflight.defaultModel).toBe('claude-sonnet-4-6');
    expect(server.modelTierPreflight.tiers).toEqual({
      fast: 'o1-mini',
      deep: 'text-embedding-3-large',
    });
    expect(server.modelTierPreflight.clientStatus).toEqual({
      default: { configured: true, warnings: [] },
      fast: {
        configured: true,
        warnings: ['missing_tool_use', 'missing_vision'],
      },
      balanced: { configured: false, warnings: ['unmapped_tier'] },
      deep: { configured: true, warnings: ['non_chat_model'] },
    });
    expect(server.modelTierPreflight.startupWarnings).toHaveLength(3);

    const cookie = await loginCookie(baseUrl, 'preflight@example.com');
    const { raw, payload } = await waitForConnectionReadyRaw(baseUrl, cookie);
    const parsed = ConnectionReadyPayloadSchema.parse(payload);

    expect(parsed.modelTierStatuses).toEqual({
      default: { configured: true, warnings: [] },
      fast: {
        configured: true,
        warnings: ['missing_tool_use', 'missing_vision'],
      },
      balanced: { configured: false, warnings: ['unmapped_tier'] },
      deep: { configured: true, warnings: ['non_chat_model'] },
    });

    // Never expose raw provider model IDs over WebSocket or /healthz.
    expect(raw).not.toContain('claude-sonnet-4-6');
    expect(raw).not.toContain('o1-mini');
    expect(raw).not.toContain('text-embedding-3-large');

    const healthRes = await fetch(`${baseUrl}/healthz`);
    const healthText = await healthRes.text();
    expect(healthText).not.toContain('claude-sonnet-4-6');
    expect(healthText).not.toContain('o1-mini');
    expect(healthText).not.toContain('text-embedding-3-large');
  });

  it('reports zero startup warnings for healthy all-omitted tiers while projecting unmapped tier status on connection.ready', async () => {
    const { baseUrl, ctx: server } = await startServer({
      BOTS_LLM_MODEL: 'agy-cli/claude-sonnet-5-5',
    });

    expect(server.modelTierPreflight.startupWarnings).toEqual([]);
    const written: string[] = [];
    writeModelTierStartupWarnings(server.modelTierPreflight.startupWarnings, {
      write: (chunk) => written.push(chunk),
    });
    expect(written).toEqual([]);

    const cookie = await loginCookie(baseUrl, 'healthy@example.com');
    const { raw, payload } = await waitForConnectionReadyRaw(baseUrl, cookie);
    const parsed = ConnectionReadyPayloadSchema.parse(payload);

    expect(parsed.modelTierStatuses).toEqual({
      default: { configured: true, warnings: [] },
      fast: { configured: false, warnings: ['unmapped_tier'] },
      balanced: { configured: false, warnings: ['unmapped_tier'] },
      deep: { configured: false, warnings: ['unmapped_tier'] },
    });
    expect(raw).not.toContain('agy-cli');
    expect(raw).not.toContain('claude-sonnet-5-5');
  });

  it('omits modelTierStatuses on connection.ready when WsGatewayDeps leaves it undefined', async () => {
    const app = Fastify({ logger: false });
    const repository = new InMemoryBotsRepository();
    const wsTicketStore = new WsTicketStore(60_000);
    const registry = new WsConnectionRegistry();
    const machineRegistry = new MachineRegistry();
    const machineCallCoordinator = new MachineCallCoordinator({
      repository,
      machineRegistry,
    });
    const { user } = await repository.createUserWithDefaultBot({
      email: 'optional-tiers@example.com',
      passwordHash: 'unused-hash',
      displayName: 'Optional Tiers',
    });
    const { ticket } = wsTicketStore.issue(user.id, 'sess-optional-tiers');

    registerWsGateway(app, {
      repository,
      wsTicketStore,
      registry,
      machineRegistry,
      machineCallCoordinator,
      orchestrator: {
        subscribeThread: vi.fn(),
        unsubscribeThread: vi.fn(),
      } as unknown as BotsServerContext['orchestrator'],
    });

    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const addr = app.server.address() as AddressInfo;
      const wsUrl = `ws://127.0.0.1:${addr.port}/ws?ticket=${encodeURIComponent(ticket)}`;
      const payload = await new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const ws = new WebSocket(wsUrl);
          ws.once('error', reject);
          ws.once('close', (code, reason) =>
            reject(
              new Error(`WS closed before connection.ready: ${code} ${reason.toString('utf8')}`),
            ),
          );
          ws.once('message', (data) => {
            const frame = JSON.parse(data.toString('utf8')) as {
              payload: Record<string, unknown>;
            };
            ws.removeAllListeners('close');
            ws.close();
            resolve(frame.payload);
          });
        },
      );
      const parsed = ConnectionReadyPayloadSchema.parse(payload);
      expect(parsed.modelTierStatuses).toBeUndefined();
      expect('modelTierStatuses' in payload).toBe(false);
    } finally {
      machineCallCoordinator.dispose();
      await app.close();
      await repository.close();
    }
  });

  it('buffers client req frames sent immediately on open while async admission is pending', async () => {
    const app = Fastify({ logger: false });
    const repository = new InMemoryBotsRepository();
    const wsTicketStore = new WsTicketStore(60_000);
    const registry = new WsConnectionRegistry();
    const machineRegistry = new MachineRegistry();
    const machineCallCoordinator = new MachineCallCoordinator({
      repository,
      machineRegistry,
    });
    const { user } = await repository.createUserWithDefaultBot({
      email: 'early-frame@example.com',
      passwordHash: 'unused-hash',
      displayName: 'Early Frame',
    });
    const origFindUser = repository.findUserById.bind(repository);
    repository.findUserById = async (id: string) => {
      await new Promise((r) => setTimeout(r, 25));
      return origFindUser(id);
    };
    const { ticket } = wsTicketStore.issue(user.id, 'sess-early-frame');

    registerWsGateway(app, {
      repository,
      wsTicketStore,
      registry,
      machineRegistry,
      machineCallCoordinator,
      orchestrator: {
        subscribeThread: vi.fn(),
        unsubscribeThread: vi.fn(),
      } as unknown as BotsServerContext['orchestrator'],
    });

    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const addr = app.server.address() as AddressInfo;
      const wsUrl = `ws://127.0.0.1:${addr.port}/ws?ticket=${encodeURIComponent(ticket)}`;
      const frames = await new Promise<Array<{ type: string; id?: string; ok?: boolean; event?: string }>>(
        (resolve, reject) => {
          const seen: Array<{ type: string; id?: string; ok?: boolean; event?: string }> = [];
          const ws = new WebSocket(wsUrl);
          ws.once('error', reject);
          ws.once('open', () => {
            ws.send(JSON.stringify({ type: 'req', id: 'early-1', method: 'bots.list', params: {} }));
          });
          ws.on('message', (data) => {
            seen.push(JSON.parse(data.toString('utf8')) as { type: string; id?: string; ok?: boolean; event?: string });
            if (seen.some((f) => f.type === 'res' && f.id === 'early-1')) {
              ws.close();
              resolve(seen);
            }
          });
        },
      );
      expect(frames[0]?.event).toBe('connection.ready');
      expect(frames.find((f) => f.id === 'early-1')?.ok).toBe(true);
    } finally {
      machineCallCoordinator.dispose();
      await app.close();
      await repository.close();
    }
  });
});

const MEMORY_ENTRYPOINT = fileURLToPath(
  new URL('../scripts/dev-server.memory.ts', import.meta.url),
);

function buildIsolatedEnv(
  overrides: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key === 'CONFIG_PATH' ||
      key.startsWith('BOTS_') ||
      key.startsWith('ANTHROPIC_')
    ) {
      continue;
    }
    env[key] = value;
  }
  return { ...env, ...overrides };
}

async function bootMemoryEntrypointAndCaptureStderr(
  envOverrides: Record<string, string>,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const tempDir = mkdtempSync(join(tmpdir(), 'bots-preflight-boot-'));
  const emptyConfigPath = join(tempDir, 'empty.yaml');
  writeFileSync(emptyConfigPath, '{}\n', 'utf8');

  try {
    return await new Promise((resolve, reject) => {
      // Spawn Node directly with `--import tsx` so SIGTERM hits dev-server.memory.ts's
      // shutdown handler directly instead of tsx's wrapper exiting 143 on Linux.
      const child = spawn(process.execPath, ['--import', 'tsx', MEMORY_ENTRYPOINT], {
        env: buildIsolatedEnv({
          CONFIG_PATH: emptyConfigPath,
          HOST: '127.0.0.1',
          PORT: '0',
          CHANNELS_ENABLED: 'false',
          ...envOverrides,
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let stopping = false;
      let killTimer: NodeJS.Timeout | undefined;

      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        reject(
          new Error(
            `Timed out waiting for dev-server.memory.ts boot.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
      }, 15_000);

      const stopChild = () => {
        if (stopping) return;
        stopping = true;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), 3_000);
      };

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.includes('[dev] bots-server (in-memory) on')) {
          stopChild();
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.once('error', (err) => {
        clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        reject(err);
      });
      child.once('exit', (code) => {
        clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        resolve({ stdout, stderr, exitCode: code });
      });
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('Primary Seam: Server entrypoint stderr startup preflight diagnostics', () => {
  it('writes startup preflight warnings once to stderr even in NODE_ENV=production when tiers are partial or incompatible', async () => {
    const result = await bootMemoryEntrypointAndCaptureStderr({
      NODE_ENV: 'production',
      ENABLE_DEV_LOGIN: 'false',
      BOTS_LLM_MODEL: 'claude-sonnet-4-6',
      BOTS_LLM_TIER_FAST: 'o1-mini',
      BOTS_LLM_TIER_DEEP: 'text-embedding-3-large',
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('Model tier preflight warning');
    const lines = result.stderr.trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(result.stderr).toContain('tier "fast" model "o1-mini"');
    expect(result.stderr).toContain('missing_tool_use');
    expect(result.stderr).toContain('missing_vision');
    expect(result.stderr).toContain('tier "deep" model "text-embedding-3-large"');
    expect(result.stderr).toContain('non_chat_model');
    expect(result.stderr).toContain('unmapped tier(s) balanced');
  }, 20_000);

  it('writes nothing to stderr when default model is compatible and all tiers are omitted', async () => {
    const result = await bootMemoryEntrypointAndCaptureStderr({
      NODE_ENV: 'development',
      BOTS_LLM_MODEL: 'agy-cli/claude-sonnet-5-5',
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
  }, 20_000);
});

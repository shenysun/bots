import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HealthResponseSchema } from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

describe('GET /healthz runtime metadata seam', () => {
  let serverCtx: BotsServerContext | null = null;

  afterEach(async () => {
    if (serverCtx) {
      await serverCtx.app.close();
      serverCtx = null;
    }
  });

  async function startServer(opts: {
    envOverrides?: Record<string, string>;
    storageMode?: 'memory' | 'mysql';
    buildCommit?: string;
  } = {}): Promise<string> {
    const env = parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-must-be-long-enough',
      ENABLE_DEV_LOGIN: 'true',
      ...opts.envOverrides,
    });

    serverCtx = await buildServer({
      env,
      repository: new InMemoryBotsRepository(),
      ...(opts.storageMode ? { storageMode: opts.storageMode } : {}),
      ...(opts.buildCommit ? { buildCommit: opts.buildCommit } : {}),
    });
    await serverCtx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = serverCtx.app.server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  it('reports storageMode="memory" and omits buildCommit when unconfigured', async () => {
    const baseUrl = await startServer();
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;

    const parsed = HealthResponseSchema.parse(body);
    expect(parsed).toEqual({
      ok: true,
      service: 'bots-server',
      devLoginEnabled: true,
      storageMode: 'memory',
    });
    expect('buildCommit' in body).toBe(false);
    expect(JSON.stringify(body)).not.toContain('test-session-secret');
  });

  it('reports buildCommit from BOTS_BUILD_COMMIT env var', async () => {
    const baseUrl = await startServer({
      envOverrides: { BOTS_BUILD_COMMIT: 'abc1234' },
    });
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    const parsed = HealthResponseSchema.parse(await res.json());

    expect(parsed.storageMode).toBe('memory');
    expect(parsed.buildCommit).toBe('abc1234');
  });

  it('honors explicit storageMode and buildCommit options', async () => {
    const baseUrl = await startServer({
      storageMode: 'mysql',
      buildCommit: 'deadbeef',
    });
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    const parsed = HealthResponseSchema.parse(await res.json());

    expect(parsed.storageMode).toBe('mysql');
    expect(parsed.buildCommit).toBe('deadbeef');
  });
});

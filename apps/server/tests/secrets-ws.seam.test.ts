import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  ExecutionSecretDtoSchema,
  type BotDto,
  type ExecutionSecretDto,
  type WsFrame,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { SELF_CONFIG_TOOL_NAMES } from '../src/mcp/self-config-mcp.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { decryptSecretValue } from '../src/secrets/crypto.js';

interface RawWsSession {
  ws: WebSocket;
  events: Array<{ event: string; payload: unknown }>;
  request: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<
    { ok: true; data: T } | { ok: false; code: string; message: string }
  >;
  close: () => void;
}

async function openRawWs(wsUrl: string, ticket: string): Promise<RawWsSession> {
  const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
  const events: RawWsSession['events'] = [];
  const pending = new Map<
    string,
    (
      res:
        | { ok: true; data: unknown }
        | { ok: false; code: string; message: string },
    ) => void
  >();

  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });

  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as WsFrame;
    if (frame.type === 'res') {
      const waiter = pending.get(frame.id);
      if (waiter) {
        pending.delete(frame.id);
        if (frame.ok) {
          waiter({ ok: true, data: frame.data });
        } else {
          waiter({
            ok: false,
            code: frame.error?.code ?? 'INTERNAL_ERROR',
            message: frame.error?.message ?? 'Unknown error',
          });
        }
      }
    } else if (frame.type === 'event') {
      events.push({ event: frame.event, payload: frame.payload });
    }
  });

  return {
    ws,
    events,
    request: <T = unknown>(method: string, params?: Record<string, unknown>) =>
      new Promise((resolve) => {
        const id = randomUUID();
        pending.set(id, resolve as (res: unknown) => void);
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
      }),
    close: () => ws.close(),
  };
}

async function registerAndOpenWs(
  baseUrl: string,
  wsUrl: string,
  email: string,
): Promise<{
  userId: string;
  defaultBot: BotDto;
  ws: RawWsSession;
}> {
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email,
      password: 'password-at-least-8',
      displayName: email.split('@')[0],
    }),
  });
  expect(regRes.status).toBe(201);
  const cookie = regRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const regBody = (await regRes.json()) as {
    user: { id: string };
  };
  const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: { cookie },
  });
  expect(ticketRes.status).toBe(200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const ws = await openRawWs(wsUrl, ticket);
  const botsRes = await ws.request<{ bots: BotDto[] }>('bots.list');
  if (!botsRes.ok || !botsRes.data.bots[0]) {
    throw new Error('Failed to load default Bot');
  }
  return { userId: regBody.user.id, defaultBot: botsRes.data.bots[0], ws };
}

describe('Execution Secrets Human-Only WS RPCs', () => {
  const servers: BotsServerContext[] = [];
  const sockets: RawWsSession[] = [];

  afterEach(async () => {
    while (sockets.length > 0) {
      sockets.pop()?.close();
    }
    while (servers.length > 0) {
      await servers.pop()?.app.close();
    }
  });

  async function startTestServer() {
    const repository = new InMemoryBotsRepository();
    const env = parseServerEnv({
      NODE_ENV: 'test',
      SESSION_SECRET: 'test-session-secret-for-secrets-ws',
      CONNECTOR_ENCRYPTION_KEY: 'test-connector-root-key-at-least-16',
      ENABLE_DEV_LOGIN: 'true',
      CHANNELS_ENABLED: 'false',
    });
    const ctx = await buildServer({
      env,
      repository,
      disableChannelStartup: true,
      disableDigestStartup: true,
    });
    servers.push(ctx);
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address() as AddressInfo;
    return {
      ctx,
      repository,
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
    };
  }

  it('never exposes any self_config MCP tool for secrets', () => {
    expect(SELF_CONFIG_TOOL_NAMES.some((name) => /secret/i.test(name))).toBe(
      false,
    );
  });

  it('supports authenticated CRUD, mount validation, write-only DTO hygiene, and cross-user isolation', async () => {
    const { ctx, repository, baseUrl, wsUrl } = await startTestServer();
    const alice = await registerAndOpenWs(
      baseUrl,
      wsUrl,
      `alice-${randomUUID()}@bots.local`,
    );
    const bob = await registerAndOpenWs(
      baseUrl,
      wsUrl,
      `bob-${randomUUID()}@bots.local`,
    );
    sockets.push(alice.ws, bob.ws);

    // Initially empty
    const list0 = await alice.ws.request<{ secrets: ExecutionSecretDto[] }>(
      'secrets.list',
    );
    expect(list0).toEqual({ ok: true, data: { secrets: [] } });

    // Validation rejects reserved names, invalid format, short values, and NUL bytes
    expect(
      await alice.ws.request('secrets.create', {
        name: 'PATH',
        value: 'sec_test_value_1234',
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(
      await alice.ws.request('secrets.create', {
        name: 'BOTS_INTERNAL',
        value: 'sec_test_value_1234',
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(
      await alice.ws.request('secrets.create', {
        name: 'GOOD_KEY',
        value: 'abc',
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(
      await alice.ws.request('secrets.create', {
        name: 'GOOD_KEY',
        value: 'sec_test_\x00nul',
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });

    // Create secret: sanitizes control chars in description and never echoes plaintext/ciphertext
    const rawValue = 'sec_test_ws_create_secret_001';
    const createdRes = await alice.ws.request<{ secret: ExecutionSecretDto }>(
      'secrets.create',
      {
        name: 'STRIPE_KEY',
        value: rawValue,
        description: 'Billing\n\tAPI\x00 key  ',
        targetScope: 'cloud_sandbox',
      },
    );
    expect(createdRes.ok).toBe(true);
    if (!createdRes.ok) throw new Error('expected ok');
    const created = createdRes.data.secret;
    expect(ExecutionSecretDtoSchema.strict().parse(created)).toEqual(created);
    expect(created.name).toBe('STRIPE_KEY');
    expect(created.description).toBe('BillingAPI key');
    expect(created.targetScope).toBe('cloud_sandbox');
    expect(JSON.stringify(createdRes)).not.toContain(rawValue);

    // Stored encrypted value decrypts with server's secretEncryptionKey
    const stored = await repository.listSecretRecordsByIds(alice.userId, [
      created.id,
    ]);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.encryptedValue).not.toContain(rawValue);
    expect(
      decryptSecretValue(stored[0]!.encryptedValue, ctx.secretEncryptionKey),
    ).toBe(rawValue);

    // Duplicate name returns CONFLICT
    expect(
      await alice.ws.request('secrets.create', {
        name: 'STRIPE_KEY',
        value: 'sec_test_dup_value_999',
      }),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });

    // Cross-user isolation: Bob cannot see, update, mount, or delete Alice's secret
    expect(await bob.ws.request('secrets.list')).toEqual({
      ok: true,
      data: { secrets: [] },
    });
    expect(
      await bob.ws.request('secrets.update', {
        secretId: created.id,
        description: 'pwned',
      }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(
      await bob.ws.request('bots.setSecrets', {
        botId: bob.defaultBot.id,
        secretIds: [created.id],
      }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(
      await bob.ws.request('secrets.delete', { secretId: created.id }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // Alice mounts secret onto default Bot
    const mountRes = await alice.ws.request<{ bot: BotDto }>(
      'bots.setSecrets',
      {
        botId: alice.defaultBot.id,
        secretIds: [created.id],
      },
    );
    expect(mountRes.ok).toBe(true);
    if (!mountRes.ok) throw new Error('expected ok');
    expect(mountRes.data.bot.secretIds).toEqual([created.id]);

    // Update rotates value and targetScope without leaking raw value
    const rotatedValue = 'sec_test_ws_rotated_secret_002';
    const updateRes = await alice.ws.request<{ secret: ExecutionSecretDto }>(
      'secrets.update',
      {
        secretId: created.id,
        value: rotatedValue,
        targetScope: 'desktop_host',
        description: 'Updated\x1f desc',
      },
    );
    expect(updateRes.ok).toBe(true);
    if (!updateRes.ok) throw new Error('expected ok');
    expect(updateRes.data.secret.targetScope).toBe('desktop_host');
    expect(updateRes.data.secret.description).toBe('Updated desc');
    expect(JSON.stringify(updateRes)).not.toContain(rotatedValue);

    const storedAfterUpdate = await repository.listSecretRecordsByIds(
      alice.userId,
      [created.id],
    );
    expect(
      decryptSecretValue(
        storedAfterUpdate[0]!.encryptedValue,
        ctx.secretEncryptionKey,
      ),
    ).toBe(rotatedValue);

    // Delete purges secret and unmounts from Bot
    const deleteRes = await alice.ws.request<{
      deleted: true;
      secretId: string;
    }>('secrets.delete', { secretId: created.id });
    expect(deleteRes).toEqual({
      ok: true,
      data: { deleted: true, secretId: created.id },
    });
    expect(
      await alice.ws.request('secrets.delete', { secretId: created.id }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(
      (await repository.findBotByIdForUser(alice.defaultBot.id, alice.userId))
        ?.secretIds,
    ).toEqual([]);

    // No broadcast frame ever leaked raw values
    const serializedEvents = JSON.stringify(alice.ws.events);
    expect(serializedEvents).not.toContain(rawValue);
    expect(serializedEvents).not.toContain(rotatedValue);
  });

  it('awaits orchestrator.releaseLeasesForBot BEFORE broadcasting secrets.updated and bots.updated on setSecrets, update, and delete', async () => {
    const { ctx, baseUrl, wsUrl } = await startTestServer();
    const alice = await registerAndOpenWs(
      baseUrl,
      wsUrl,
      `ordering-${randomUUID()}@bots.local`,
    );
    sockets.push(alice.ws);

    const timeline: string[] = [];
    const origRelease = ctx.orchestrator.releaseLeasesForBot.bind(
      ctx.orchestrator,
    );
    ctx.orchestrator.releaseLeasesForBot = async (botId: string) => {
      timeline.push(`release:start:${botId}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
      await origRelease(botId);
      timeline.push(`release:done:${botId}`);
    };
    const origBroadcast = ctx.registry.broadcastToUser.bind(ctx.registry);
    ctx.registry.broadcastToUser = (userId, event, payload) => {
      if (event === 'secrets.updated' || event === 'bots.updated') {
        timeline.push(`broadcast:${event}`);
      }
      return origBroadcast(userId, event, payload);
    };

    const createdRes = await alice.ws.request<{ secret: ExecutionSecretDto }>(
      'secrets.create',
      {
        name: 'ORDER_TEST_KEY',
        value: 'sec_test_order_value_1',
      },
    );
    if (!createdRes.ok) throw new Error('expected ok');
    const secretId = createdRes.data.secret.id;

    // 1. bots.setSecrets: releaseLeasesForBot settles before bots.updated
    timeline.length = 0;
    const mountRes = await alice.ws.request('bots.setSecrets', {
      botId: alice.defaultBot.id,
      secretIds: [secretId],
    });
    expect(mountRes.ok).toBe(true);
    expect(timeline).toEqual([
      `release:start:${alice.defaultBot.id}`,
      `release:done:${alice.defaultBot.id}`,
      'broadcast:bots.updated',
    ]);

    // 2. secrets.update on mounted secret: releaseLeasesForBot settles before secrets.updated
    timeline.length = 0;
    const updateRes = await alice.ws.request('secrets.update', {
      secretId,
      targetScope: 'cloud_sandbox',
    });
    expect(updateRes.ok).toBe(true);
    expect(timeline).toEqual([
      `release:start:${alice.defaultBot.id}`,
      `release:done:${alice.defaultBot.id}`,
      'broadcast:secrets.updated',
    ]);

    // 3. secrets.delete on mounted secret: releaseLeasesForBot settles before secrets.updated AND bots.updated
    timeline.length = 0;
    const deleteRes = await alice.ws.request('secrets.delete', { secretId });
    expect(deleteRes.ok).toBe(true);
    expect(timeline).toEqual([
      `release:start:${alice.defaultBot.id}`,
      `release:done:${alice.defaultBot.id}`,
      'broadcast:secrets.updated',
      'broadcast:bots.updated',
    ]);
  });
});

import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  createBotsClient,
  type BotsClient,
  type PlatformBridge,
  type WebSocketLike,
} from '@bots/client-core';
import type { SkillDto, WsFrame } from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

function createNodePlatformBridge(): PlatformBridge {
  const cookies = new Map<string, string>();
  const storageMap = new Map<string, string>();

  const nodeFetch: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookies.size > 0) {
      headers.set(
        'cookie',
        [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
      );
    }
    const res = await globalThis.fetch(input, { ...init, headers });
    const setCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = pair.slice(0, eqIdx).trim();
      const val = pair.slice(eqIdx + 1).trim();
      if (val === '' || raw.includes('Max-Age=0')) {
        cookies.delete(name);
      } else {
        cookies.set(name, val);
      }
    }
    return res;
  };

  return {
    fetch: nodeFetch,
    createWebSocket: (url: string) =>
      new WebSocket(url) as unknown as WebSocketLike,
    storage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => {
        storageMap.set(k, v);
      },
      removeItem: (k) => {
        storageMap.delete(k);
      },
    },
    randomUUID: () => crypto.randomUUID(),
  };
}

type RawWsResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; code: string; message: string; details?: unknown };

interface RawWsSession {
  ws: WebSocket;
  events: Array<{
    event: string;
    payload: unknown;
    leasesAtEvent?: Record<string, boolean>;
  }>;
  request: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<RawWsResponse<T>>;
  close: () => void;
}

async function openRawWs(
  wsUrl: string,
  ticket: string,
  inspectLeases?: () => Record<string, boolean>,
): Promise<RawWsSession> {
  const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
  const events: RawWsSession['events'] = [];
  const pending = new Map<string, (res: RawWsResponse) => void>();

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    ws.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    ws.once('close', (code, reason) => {
      if (!settled) {
        settled = true;
        reject(
          new Error(
            `WS closed before ready (${code}: ${reason.toString('utf8')})`,
          ),
        );
      }
    });
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as WsFrame;
      if (frame.type === 'event') {
        events.push({
          event: frame.event,
          payload: frame.payload,
          ...(inspectLeases ? { leasesAtEvent: inspectLeases() } : {}),
        });
        if (frame.event === 'connection.ready' && !settled) {
          settled = true;
          resolve();
        }
      } else if (frame.type === 'res') {
        const resolver = pending.get(frame.id);
        if (resolver) {
          pending.delete(frame.id);
          if (frame.ok) {
            resolver({ ok: true, data: frame.data });
          } else {
            resolver({
              ok: false,
              code: frame.error?.code ?? 'UNKNOWN',
              message: frame.error?.message ?? 'Unknown error',
              ...(frame.error?.details !== undefined
                ? { details: frame.error.details }
                : {}),
            });
          }
        }
      }
    });
  });

  return {
    ws,
    events,
    request<T = unknown>(method: string, params: Record<string, unknown> = {}) {
      const id = randomUUID();
      return new Promise<RawWsResponse<T>>((resolve) => {
        pending.set(id, (res) => resolve(res as RawWsResponse<T>));
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
      });
    },
    close() {
      ws.close();
    },
  };
}

class SimpleWarmupRunner implements InferenceRunner {
  readonly requests: InferenceRunRequest[] = [];

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    const sessionId = request.resumeSessionId ?? `sdk-sess-${randomUUID()}`;
    const projectKey = request.claudeConfigDir.replace(/[^a-zA-Z0-9_-]/g, '-');
    yield { type: 'session_id', sessionId };
    const replyText = `ok:${request.userMessage}`;
    yield { type: 'text_delta', delta: replyText };
    const nowIso = new Date().toISOString();
    await request.sessionStore.append(
      { projectKey, sessionId },
      [
        {
          type: 'user',
          uuid: `u-${randomUUID()}`,
          timestamp: nowIso,
          message: { role: 'user', content: request.userMessage },
        },
        {
          type: 'assistant',
          uuid: `a-${randomUUID()}`,
          timestamp: nowIso,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: replyText }],
          },
        },
      ],
    );
    yield {
      type: 'completed',
      message: {
        id: randomUUID(),
        role: 'assistant',
        content: replyText,
        createdAt: nowIso,
      },
    };
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Primary Seam: WS skills.create and save-time secret guard', () => {
  let serverCtx: BotsServerContext | null = null;
  const cleanupClients: BotsClient[] = [];
  const cleanupSockets: RawWsSession[] = [];

  afterEach(async () => {
    for (const s of cleanupSockets) s.close();
    cleanupSockets.length = 0;
    for (const c of cleanupClients) c.dispose();
    cleanupClients.length = 0;
    if (serverCtx) {
      await serverCtx.app.close();
      serverCtx = null;
    }
  });

  async function setupServer() {
    const env = parseServerEnv({
      NODE_ENV: 'test',
      SESSION_SECRET: 'test-secret-value-at-least-16',
      BOTS_SESSION_LEASE_TTL_MS: '60000',
    });
    const repository = new InMemoryBotsRepository();
    const runner = new SimpleWarmupRunner();
    serverCtx = await buildServer({ env, repository, inferenceRunner: runner });
    await serverCtx.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (serverCtx.app.server.address() as AddressInfo).port;
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      wsUrl: `ws://127.0.0.1:${port}/ws`,
      repository,
      runner,
      orchestrator: serverCtx.orchestrator,
    };
  }

  async function registerAndConnect(
    baseUrl: string,
    wsUrl: string,
    email: string,
  ) {
    const bridge = createNodePlatformBridge();
    const client = createBotsClient({ baseUrl, wsUrl, bridge });
    cleanupClients.push(client);
    await client.register({
      email,
      password: 'password123',
      displayName: email.split('@')[0]!,
    });
    await waitFor(() => client.getState().wsStatus === 'connected');
    const ticketRes = await bridge.fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    return { client, ticket, userId: client.getState().user!.id };
  }

  it('creates Skills via WS with multi-Bot mount, mountBotIds: [], omitted mountBotIds (default []), and releases leases before skills.updated & bots.updated', async () => {
    const { baseUrl, wsUrl, repository, runner, orchestrator } =
      await setupServer();

    const userA = await registerAndConnect(
      baseUrl,
      wsUrl,
      `ws-skill-a-${randomUUID()}@bots.local`,
    );
    const bot1Id = userA.client.getState().bots[0]!.id;
    const { bot: bot2 } = await repository.createDerivedBot({
      userId: userA.userId,
      name: 'Reviewer',
      systemPrompt: 'Review code carefully.',
    });

    // Warm up idle leases on both Bots so we can assert State-before-Broadcast lease release
    await userA.client.sendMessage(bot1Id, 'Warm bot1');
    await waitFor(
      () =>
        runner.requests.length === 1 &&
        !userA.client.getState().activeRunBySessionId[bot1Id],
    );
    await userA.client.sendMessage(bot2.id, 'Warm bot2');
    await waitFor(
      () =>
        runner.requests.length === 2 &&
        !userA.client.getState().activeRunBySessionId[bot2.id],
    );
    expect(orchestrator.hasActiveLease(bot1Id)).toBe(true);
    expect(orchestrator.hasActiveLease(bot2.id)).toBe(true);

    const wsA = await openRawWs(wsUrl, userA.ticket, () => ({
      [bot1Id]: orchestrator.hasActiveLease(bot1Id),
      [bot2.id]: orchestrator.hasActiveLease(bot2.id),
    }));
    cleanupSockets.push(wsA);

    // 1. Multi-Bot mount: releases leases on BOTH bots BEFORE skills.updated & bots.updated
    wsA.events.length = 0;
    const multiRes = await wsA.request<{ skill: SkillDto }>('skills.create', {
      name: 'Release Triage!',
      description: 'Triage production releases',
      content: '# Release Triage\n\n1. Check dashboard',
      mountBotIds: [bot1Id, bot2.id, bot1Id],
    });
    expect(multiRes.ok).toBe(true);
    if (!multiRes.ok) return;
    expect(multiRes.data.skill.slug).toBe('release-triage');
    expect(multiRes.data.skill.mountedBotIds).toEqual([bot1Id, bot2.id]);

    await waitFor(
      () =>
        wsA.events.some((e) => e.event === 'skills.updated') &&
        wsA.events.some((e) => e.event === 'bots.updated'),
    );
    const skillsEvt = wsA.events.find((e) => e.event === 'skills.updated')!;
    const botsEvt = wsA.events.find((e) => e.event === 'bots.updated')!;
    expect(skillsEvt.leasesAtEvent).toEqual({
      [bot1Id]: false,
      [bot2.id]: false,
    });
    expect(botsEvt.leasesAtEvent).toEqual({
      [bot1Id]: false,
      [bot2.id]: false,
    });

    // 2. Explicit mountBotIds: [] creates unmounted Skill with skills.updated only (no bots.updated)
    wsA.events.length = 0;
    const emptyMountRes = await wsA.request<{ skill: SkillDto }>(
      'skills.create',
      {
        name: 'Standalone Checklist',
        description: 'Unmounted checklist',
        content: '# Standalone\n\n- Step 1',
        mountBotIds: [],
      },
    );
    expect(emptyMountRes.ok).toBe(true);
    if (!emptyMountRes.ok) return;
    expect(emptyMountRes.data.skill.mountedBotIds).toEqual([]);
    await waitFor(() => wsA.events.some((e) => e.event === 'skills.updated'));
    expect(wsA.events.map((e) => e.event)).toEqual(['skills.updated']);

    // 3. Omitted mountBotIds defaults to [] on WS (unlike MCP which defaults to [currentBotId])
    wsA.events.length = 0;
    const omittedMountRes = await wsA.request<{ skill: SkillDto }>(
      'skills.create',
      {
        name: 'Omitted Mount Skill',
        description: 'Defaults to unmounted on WS',
        content: '# Omitted\n\n- Step 1',
      },
    );
    expect(omittedMountRes.ok).toBe(true);
    if (!omittedMountRes.ok) return;
    expect(omittedMountRes.data.skill.mountedBotIds).toEqual([]);
    await waitFor(() => wsA.events.some((e) => e.event === 'skills.updated'));
    expect(wsA.events.map((e) => e.event)).toEqual(['skills.updated']);
  });
});

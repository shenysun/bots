import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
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
import type { SelfConfigToolName } from '../src/mcp/self-config-mcp.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

function createNodePlatformBridge(): {
  bridge: PlatformBridge;
  getCookieHeader: () => string;
} {
  const cookies = new Map<string, string>();
  const storageMap = new Map<string, string>();

  const getCookieHeader = () =>
    [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

  const nodeFetch: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookies.size > 0) {
      headers.set('cookie', getCookieHeader());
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
    getCookieHeader,
    bridge: {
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
    },
  };
}

interface RawWsSession {
  ws: WebSocket;
  events: Array<{ event: string; payload: unknown; leaseActiveAtEvent?: boolean }>;
  request: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<{ ok: true; data: T } | { ok: false; code: string; message: string }>;
  close: () => void;
}

async function openRawWs(
  wsUrl: string,
  ticket: string,
  inspectLease?: () => boolean,
): Promise<RawWsSession> {
  const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
  const events: RawWsSession['events'] = [];
  const pending = new Map<
    string,
    (res: { ok: true; data: unknown } | { ok: false; code: string; message: string }) => void
  >();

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
        reject(new Error(`WS closed before ready (${code}: ${reason.toString('utf8')})`));
      }
    });
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as WsFrame;
      if (frame.type === 'event') {
        events.push({
          event: frame.event,
          payload: frame.payload,
          ...(inspectLease ? { leaseActiveAtEvent: inspectLease() } : {}),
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
      return new Promise((resolve) => {
        pending.set(id, (res) => resolve(res as never));
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
      });
    },
    close() {
      ws.close();
    },
  };
}

interface PlannedToolCall {
  name: SelfConfigToolName;
  args: unknown;
}

class SkillProgrammableRunner implements InferenceRunner {
  readonly requests: InferenceRunRequest[] = [];
  private readonly queue: PlannedToolCall[][] = [];

  planTurn(calls: PlannedToolCall[]): void {
    this.queue.push(calls);
  }

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    const planned = this.queue.shift() ?? [];
    const sessionId = request.resumeSessionId ?? `sdk-sess-${randomUUID()}`;
    const projectKey = request.claudeConfigDir.replace(/[^a-zA-Z0-9_-]/g, '-');
    yield { type: 'session_id', sessionId };

    const resultsSummary: string[] = [];
    for (const call of planned) {
      const toolCallId = `tool-${randomUUID()}`;
      yield {
        type: 'tool_started',
        toolCallId,
        name: call.name,
        summary: call.name,
        input: call.args,
      };
      const result = await request.selfConfigTools.invoke(call.name, call.args);
      resultsSummary.push(`${call.name}:${result.code}`);
      yield {
        type: 'tool_completed',
        toolCallId,
        name: call.name,
        summary: `${call.name} (${result.code})`,
        output: result,
        isError: !result.ok,
      };
    }

    const replyText =
      resultsSummary.length > 0
        ? `Done [${resultsSummary.join(', ')}]`
        : `Slugs [${(request.mountedSkillSlugs ?? []).join(',')}]`;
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

describe('Primary Seam: Skills WS control handlers, lease drop & MCP auto-continuation', () => {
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
    const runner = new SkillProgrammableRunner();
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

  async function registerAndConnect(baseUrl: string, wsUrl: string, email: string) {
    const { bridge } = createNodePlatformBridge();
    const client = createBotsClient({ baseUrl, wsUrl, bridge });
    cleanupClients.push(client);
    await client.register({
      email,
      password: 'password123',
      displayName: email.split('@')[0]!,
    });
    await waitFor(() => client.getState().wsStatus === 'connected');
    // Also fetch a WS ticket for raw protocol RPC verification (skills.list / skills.delete)
    const ticketRes = await bridge.fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    return { client, ticket, userId: client.getState().user!.id };
  }

  it('handles WS skills.list and skills.delete with ownership isolation, lease drop before broadcast, and bots.updated', async () => {
    const { baseUrl, wsUrl, repository, runner, orchestrator } =
      await setupServer();

    const userA = await registerAndConnect(
      baseUrl,
      wsUrl,
      `skills-a-${randomUUID()}@bots.local`,
    );
    const userB = await registerAndConnect(
      baseUrl,
      wsUrl,
      `skills-b-${randomUUID()}@bots.local`,
    );
    const botAId = userA.client.getState().bots[0]!.id;

    // Seed skills for A (mounted on botA) and B
    const skillA = await repository.createSkill({
      userId: userA.userId,
      name: 'Audit Flow',
      slug: 'audit-flow',
      description: 'Security audit steps',
      content: '# Audit\n\nCheck auth boundaries.',
      mountBotIds: [botAId],
    });
    await repository.createSkill({
      userId: userB.userId,
      name: 'User B Skill',
      slug: 'user-b-skill',
      description: 'Private to B',
      content: '# Private B',
    });

    // Run one turn on botA so an active idle lease with materialized SKILL.md exists
    await userA.client.sendMessage(botAId, 'Warm up lease');
    await waitFor(
      () =>
        runner.requests.length === 1 &&
        !userA.client.getState().activeRunBySessionId[botAId],
    );
    const leaseDir = runner.requests[0]!.claudeConfigDir;
    expect(orchestrator.hasActiveLease(botAId)).toBe(true);
    expect(existsSync(join(leaseDir, 'skills', 'audit-flow', 'SKILL.md'))).toBe(
      true,
    );

    const wsA = await openRawWs(wsUrl, userA.ticket, () =>
      orchestrator.hasActiveLease(botAId),
    );
    const wsB = await openRawWs(wsUrl, userB.ticket);
    cleanupSockets.push(wsA, wsB);

    // 1. skills.list returns only caller's skills
    const listA = await wsA.request<{ skills: SkillDto[] }>('skills.list');
    expect(listA.ok).toBe(true);
    if (listA.ok) {
      expect(listA.data.skills.map((s) => s.id)).toEqual([skillA.id]);
    }
    const listB = await wsB.request<{ skills: SkillDto[] }>('skills.list');
    expect(listB.ok).toBe(true);
    if (listB.ok) {
      expect(listB.data.skills.map((s) => s.slug)).toEqual(['user-b-skill']);
    }

    // 2. Ownership isolation: User B cannot delete User A's skill
    const crossDelete = await wsB.request('skills.delete', {
      skillId: skillA.id,
    });
    expect(crossDelete.ok).toBe(false);
    if (!crossDelete.ok) {
      expect(crossDelete.code).toBe('NOT_FOUND');
    }
    expect(orchestrator.hasActiveLease(botAId)).toBe(true);

    // 3. User A deletes skillA: lease must be dropped BEFORE skills.updated & bots.updated arrive
    wsA.events.length = 0;
    const delA = await wsA.request<{ deleted: true; skillId: string }>(
      'skills.delete',
      { skillId: skillA.id },
    );
    expect(delA.ok).toBe(true);
    if (delA.ok) {
      expect(delA.data).toEqual({ deleted: true, skillId: skillA.id });
    }

    await waitFor(
      () =>
        wsA.events.some((e) => e.event === 'skills.updated') &&
        wsA.events.some((e) => e.event === 'bots.updated'),
    );
    const skillsEvt = wsA.events.find((e) => e.event === 'skills.updated')!;
    const botsEvt = wsA.events.find((e) => e.event === 'bots.updated')!;
    expect(skillsEvt.leaseActiveAtEvent).toBe(false);
    expect(botsEvt.leaseActiveAtEvent).toBe(false);
    expect(existsSync(leaseDir)).toBe(false);
    expect((skillsEvt.payload as { skills: SkillDto[] }).skills).toEqual([]);
    expect(
      userA.client.getState().bots.find((b) => b.id === botAId)?.skillIds,
    ).toEqual([]);

    // 4. Deleting again returns NOT_FOUND; blank skillId returns VALIDATION_ERROR
    const delAgain = await wsA.request('skills.delete', { skillId: skillA.id });
    expect(delAgain.ok).toBe(false);
    if (!delAgain.ok) {
      expect(delAgain.code).toBe('NOT_FOUND');
    }
    const delInvalid = await wsA.request('skills.delete', { skillId: '   ' });
    expect(delInvalid.ok).toBe(false);
    if (!delInvalid.ok) {
      expect(delInvalid.code).toBe('VALIDATION_ERROR');
    }
  });

  it('auto-continues after create_skill/set_bot_skills with continueAfterApply and drops affected idle Bot leases immediately', async () => {
    const { baseUrl, wsUrl, repository, runner, orchestrator } =
      await setupServer();

    const userA = await registerAndConnect(
      baseUrl,
      wsUrl,
      `skills-cont-${randomUUID()}@bots.local`,
    );
    const primeId = userA.client.getState().bots[0]!.id;
    const specialist = await repository.createDerivedBot({
      userId: userA.userId,
      name: 'Specialist',
      systemPrompt: 'Specialist bot.',
    });
    const specialistId = specialist.bot.id;

    // Warm up Specialist's idle lease
    await userA.client.sendMessage(specialistId, 'Hello specialist');
    await waitFor(
      () =>
        runner.requests.length === 1 &&
        !userA.client.getState().activeRunBySessionId[specialistId],
    );
    const specialistOldDir = runner.requests[0]!.claudeConfigDir;
    expect(orchestrator.hasActiveLease(specialistId)).toBe(true);

    // 1. Prime creates a skill mounted on Prime with continueAfterApply: true
    //    -> Server automatically runs 1 continuation turn with SKILL.md materialized!
    runner.planTurn([
      {
        name: 'create_skill',
        args: {
          name: 'Incident Triage',
          description: 'Triage production incidents step by step',
          content: '# Incident Triage\n\n1. Check blast radius',
          continueAfterApply: true,
        },
      },
    ]);
    runner.planTurn([]);

    await userA.client.sendMessage(
      primeId,
      'Create an Incident Triage skill and triage this alert now',
    );
    await waitFor(
      () =>
        runner.requests.length === 3 &&
        !userA.client.getState().activeRunBySessionId[primeId],
    );

    const contReq = runner.requests[2]!;
    expect(contReq.mountedSkillSlugs).toEqual(['incident-triage']);
    const materializedPath = join(
      contReq.claudeConfigDir,
      'skills',
      'incident-triage',
      'SKILL.md',
    );
    expect(existsSync(materializedPath)).toBe(true);
    expect(readFileSync(materializedPath, 'utf8')).toContain(
      'Check blast radius',
    );

    const createdSkill = (
      await repository.listSkillsByUserId(userA.userId)
    )[0]!;

    // 2. Prime mounts the skill onto Specialist via cross-Bot set_bot_skills
    //    -> Specialist's idle lease drops immediately
    runner.planTurn([
      {
        name: 'set_bot_skills',
        args: {
          botId: specialistId,
          skillIds: [createdSkill.id],
        },
      },
    ]);
    await userA.client.sendMessage(primeId, 'Mount Incident Triage on Specialist');
    await waitFor(
      () =>
        runner.requests.length === 4 &&
        !userA.client.getState().activeRunBySessionId[primeId],
    );
    expect(orchestrator.hasActiveLease(specialistId)).toBe(false);
    expect(existsSync(specialistOldDir)).toBe(false);

    // 3. Specialist's next turn mounts incident-triage
    await userA.client.sendMessage(specialistId, 'Run triage');
    await waitFor(
      () =>
        runner.requests.length === 5 &&
        !userA.client.getState().activeRunBySessionId[specialistId],
    );
    expect(runner.requests[4]!.mountedSkillSlugs).toEqual(['incident-triage']);
    expect(orchestrator.hasActiveLease(specialistId)).toBe(true);

    // 4. Prime calls delete_skill(userConfirmed: true) -> cascades unmount & drops BOTH Prime and Specialist leases
    runner.planTurn([
      {
        name: 'delete_skill',
        args: {
          skillId: createdSkill.id,
          userConfirmed: true,
        },
      },
    ]);
    await userA.client.sendMessage(primeId, 'Confirmed, delete Incident Triage');
    await waitFor(
      () =>
        runner.requests.length === 6 &&
        !userA.client.getState().activeRunBySessionId[primeId],
    );
    expect(orchestrator.hasActiveLease(primeId)).toBe(false);
    expect(orchestrator.hasActiveLease(specialistId)).toBe(false);
    expect(await repository.listSkillsByUserId(userA.userId)).toEqual([]);
  });
});

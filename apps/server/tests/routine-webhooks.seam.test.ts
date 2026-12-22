import { randomUUID } from 'node:crypto';
import type { RoutineDto } from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_AUTO_RUNS_PER_HOUR_PER_USER } from '../src/repositories/routine-types.js';
import { generateWebhookToken } from '../src/routines/webhook-token.js';
import { waitFor } from './support/async.js';
import { startedTurn } from './support/controlled-inference-runner.js';
import { sendOn, startChatRig, type ChatRig } from './support/chat-rig.js';

function serverBaseUrl(rig: ChatRig): string {
  const addr = rig.server.app.server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Server is not listening on a TCP port');
  }
  return `http://127.0.0.1:${addr.port}`;
}

describe('Routine webhook HTTP ingress seam', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  async function startRig(options: {
    nowMs?: () => number;
    retryIntervalMs?: number;
    maxRetryWindowMs?: number;
  } = {}): Promise<ChatRig> {
    const rig = await startChatRig({
      routineNowMs: options.nowMs,
      routinePollIntervalMs: 60_000,
      routineRetryIntervalMs: options.retryIntervalMs ?? 25,
      routineMaxRetryWindowMs: options.maxRetryWindowMs ?? 300,
    });
    closers.push(() => rig.close());
    return rig;
  }

  async function createWebhookRoutine(
    rig: ChatRig,
    overrides: {
      name?: string;
      prompt?: string;
      enabled?: boolean;
    } = {},
  ) {
    const generated = generateWebhookToken();
    const record = await rig.repository.createRoutine({
      userId: rig.userId,
      name: overrides.name ?? 'Deploy Alert',
      prompt: overrides.prompt ?? 'Inspect this webhook event and summarize.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: generated.tokenPrefix },
      webhookTokenHash: generated.tokenHash,
      enabled: overrides.enabled ?? true,
      nextRunAt: null,
    });
    return { record, token: generated.token };
  }

  it('authenticates via Authorization Bearer and accepts arbitrary content-types with 202 Accepted', async () => {
    const rig = await startRig();
    const { record, token } = await createWebhookRoutine(rig);
    const rawPayload = 'event=deploy&env=prod&malformed={not-json';

    const res = await fetch(
      `${serverBaseUrl(rig)}/api/webhooks/routines/${record.id}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: rawPayload,
      },
    );

    expect(res.status).toBe(202);
    const body = (await res.json()) as { accepted: boolean; routineId: string };
    expect(body).toEqual({ accepted: true, routineId: record.id });

    const turn = await startedTurn(rig.runner, 0);
    expect(turn.request.userMessage).toContain('Inspect this webhook event and summarize.');
    expect(turn.request.userMessage).toContain(rawPayload);
    turn.bindSession(`sdk-${randomUUID()}`);
    turn.text('Handled deploy event.');
    turn.complete();

    await rig.server.routineScheduler.waitForIdle();
    const refreshed = await rig.repository.findRoutineById(record.id);
    expect(refreshed?.lastRunStatus).toBe('succeeded');
  });

  it('authenticates via ?token= query parameter and supports empty body', async () => {
    const rig = await startRig();
    const { record, token } = await createWebhookRoutine(rig, {
      prompt: 'Run quick health check.',
    });

    const res = await fetch(
      `${serverBaseUrl(rig)}/api/webhooks/routines/${record.id}?token=${encodeURIComponent(token)}`,
      { method: 'POST' },
    );

    expect(res.status).toBe(202);
    const turn = await startedTurn(rig.runner, 0);
    expect(turn.request.userMessage).toContain('Run quick health check.');
    turn.bindSession(`sdk-${randomUUID()}`);
    turn.text('Health check ok.');
    turn.complete();
    await rig.server.routineScheduler.waitForIdle();
  });

  it('rejects missing, invalid, rotated, disabled, deleted, non-webhook, and unknown routines uniformly with 401', async () => {
    const rig = await startRig();
    const { record: active, token: oldToken } = await createWebhookRoutine(rig);
    const { record: disabled, token: disabledToken } =
      await createWebhookRoutine(rig, { enabled: false });
    const { record: deleted, token: deletedToken } =
      await createWebhookRoutine(rig);
    await rig.repository.deleteRoutine(deleted.id, rig.userId);

    const scheduled = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Scheduled Only',
      prompt: 'Not a webhook',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '*/15 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date(Date.now() + 600_000),
    });

    // Rotate active routine token so oldToken becomes invalid
    const rotated = generateWebhookToken();
    await rig.repository.rotateRoutineWebhookToken(active.id, rig.userId, {
      tokenHash: rotated.tokenHash,
      tokenPrefix: rotated.tokenPrefix,
    });

    const cases: Array<{ url: string; headers?: Record<string, string> }> = [
      { url: `${serverBaseUrl(rig)}/api/webhooks/routines/${active.id}` },
      {
        url: `${serverBaseUrl(rig)}/api/webhooks/routines/${active.id}`,
        headers: { Authorization: 'Bearer wrong-token' },
      },
      {
        url: `${serverBaseUrl(rig)}/api/webhooks/routines/${active.id}`,
        headers: { Authorization: `Bearer ${oldToken}` },
      },
      {
        url: `${serverBaseUrl(rig)}/api/webhooks/routines/${disabled.id}`,
        headers: { Authorization: `Bearer ${disabledToken}` },
      },
      {
        url: `${serverBaseUrl(rig)}/api/webhooks/routines/${deleted.id}`,
        headers: { Authorization: `Bearer ${deletedToken}` },
      },
      {
        url: `${serverBaseUrl(rig)}/api/webhooks/routines/${scheduled.id}`,
        headers: { Authorization: `Bearer ${rotated.token}` },
      },
      {
        url: `${serverBaseUrl(rig)}/api/webhooks/routines/nonexistent-id`,
        headers: { Authorization: `Bearer ${rotated.token}` },
      },
    ];

    const bodies = new Set<string>();
    for (const c of cases) {
      const res = await fetch(c.url, {
        method: 'POST',
        headers: c.headers,
        body: 'ping',
      });
      expect(res.status).toBe(401);
      bodies.add(await res.text());
    }
    // Uniform response body prevents routine existence leakage
    expect(bodies.size).toBe(1);
    expect(rig.runner.turns.length).toBe(0);
  });

  it('rejects payloads exceeding 64 KB with 413 PAYLOAD_TOO_LARGE', async () => {
    const rig = await startRig();
    const { record, token } = await createWebhookRoutine(rig);
    const oversized = Buffer.alloc(64 * 1024 + 1, 'a');

    const res = await fetch(
      `${serverBaseUrl(rig)}/api/webhooks/routines/${record.id}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
        },
        body: oversized,
      },
    );

    expect(res.status).toBe(413);
    const json = (await res.json()) as { error?: { code?: string } };
    expect(json.error?.code).toBe('PAYLOAD_TOO_LARGE');
    expect(rig.runner.turns.length).toBe(0);
  });

  it('truncates payloads above 16 KB safely on UTF-8 boundaries with a truncation marker', async () => {
    const rig = await startRig();
    const { record, token } = await createWebhookRoutine(rig, {
      prompt: 'Analyze payload.',
    });
    // 16382 ASCII bytes + 4-byte emoji '🚀' straddling the 16 KB (16384) boundary + extra data
    const prefix = 'x'.repeat(16_382);
    const bodyText = `${prefix}🚀TAIL_SHOULD_NOT_APPEAR_${'z'.repeat(2000)}`;
    expect(Buffer.byteLength(bodyText, 'utf8')).toBeGreaterThan(16 * 1024);
    expect(Buffer.byteLength(bodyText, 'utf8')).toBeLessThan(64 * 1024);

    const res = await fetch(
      `${serverBaseUrl(rig)}/api/webhooks/routines/${record.id}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'text/plain; charset=utf-8',
        },
        body: bodyText,
      },
    );

    expect(res.status).toBe(202);
    const turn = await startedTurn(rig.runner, 0);
    const msg = turn.request.userMessage;
    expect(msg).toContain('Analyze payload.');
    expect(msg).not.toContain('TAIL_SHOULD_NOT_APPEAR');
    expect(msg).not.toContain('\uFFFD');
    expect(msg).toMatch(/truncated/i);

    turn.bindSession(`sdk-${randomUUID()}`);
    turn.text('Analyzed truncated payload.');
    turn.complete();
    await rig.server.routineScheduler.waitForIdle();
  });

  it('returns 429 RATE_LIMITED when hourly automatic quota is exhausted', async () => {
    const clockMs = Date.parse('2026-12-22T10:00:00.000Z');
    const rig = await startRig({ nowMs: () => clockMs });
    const { record, token } = await createWebhookRoutine(rig);

    for (let i = 0; i < MAX_AUTO_RUNS_PER_HOUR_PER_USER; i += 1) {
      await rig.repository.tryConsumeAutomaticRunQuota({
        userId: rig.userId,
        routineId: record.id,
        triggerKind: 'webhook',
        now: new Date(clockMs - 1_000),
        windowMs: 60 * 60 * 1000,
        maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
      });
    }

    const updatedFrames: RoutineDto[][] = [];
    rig.first.client.ws.onEvent('routines.updated', (p) => {
      updatedFrames.push(p.routines);
    });

    const res = await fetch(
      `${serverBaseUrl(rig)}/api/webhooks/routines/${record.id}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ event: 'burst' }),
      },
    );

    expect(res.status).toBe(429);
    const json = (await res.json()) as { error?: { code?: string } };
    expect(json.error?.code).toBe('RATE_LIMITED');
    expect(rig.runner.turns.length).toBe(0);

    const refreshed = await rig.repository.findRoutineById(record.id);
    expect(refreshed?.lastRunStatus).toBe('rate_limited');
    await waitFor(() => updatedFrames.length >= 1);
  });

  it('returns 202 Accepted immediately while target session is busy and dispatches asynchronously once free', async () => {
    const rig = await startRig({ retryIntervalMs: 20, maxRetryWindowMs: 500 });
    const { record, token } = await createWebhookRoutine(rig, {
      prompt: 'Process async webhook.',
    });

    // Occupy the target session with a live user turn
    await sendOn(rig.first.client, rig.botId, 'User turn in progress');
    const userTurn = await startedTurn(rig.runner, 0);

    // Webhook returns 202 immediately without waiting for userTurn to complete
    const res = await fetch(
      `${serverBaseUrl(rig)}/api/webhooks/routines/${record.id}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'text/plain',
        },
        body: 'alert=cpu_high',
      },
    );
    expect(res.status).toBe(202);
    expect(rig.runner.turns.length).toBe(1);

    // Finish user turn -> webhook retry should pick up the session
    userTurn.bindSession(`sdk-${randomUUID()}`);
    userTurn.text('User reply.');
    userTurn.complete();

    const webhookTurn = await startedTurn(rig.runner, 1);
    expect(webhookTurn.request.userMessage).toContain('Process async webhook.');
    expect(webhookTurn.request.userMessage).toContain('alert=cpu_high');
    webhookTurn.bindSession(`sdk-${randomUUID()}`);
    webhookTurn.text('Alert acknowledged.');
    webhookTurn.complete();

    await rig.server.routineScheduler.waitForIdle();
    const refreshed = await rig.repository.findRoutineById(record.id);
    expect(refreshed?.lastRunStatus).toBe('succeeded');
  });
});

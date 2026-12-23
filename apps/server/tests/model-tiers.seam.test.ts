import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { waitFor } from './support/async.js';

class RecordingInferenceRunner implements InferenceRunner {
  readonly requests: InferenceRunRequest[] = [];
  readonly sessionIds: string[] = [];

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    const sessionId = request.resumeSessionId ?? `sdk-sess-${randomUUID()}`;
    this.sessionIds.push(sessionId);
    yield { type: 'session_id', sessionId };
    yield { type: 'text_delta', delta: `model:${request.model}` };
    yield {
      type: 'completed',
      message: {
        id: randomUUID(),
        role: 'assistant',
        content: `model:${request.model}`,
        createdAt: new Date().toISOString(),
      },
    };
  }
}

describe('Model tiering vertical slice (orchestrator & self-config)', () => {
  const servers: BotsServerContext[] = [];

  afterEach(async () => {
    for (const server of servers) {
      await server.app.close();
    }
    servers.length = 0;
  });

  async function startTestServer(extraEnv: Record<string, string> = {}) {
    const repository = new InMemoryBotsRepository();
    const runner = new RecordingInferenceRunner();
    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-0123456789',
      ENABLE_DEV_LOGIN: 'true',
      BOTS_LLM_MODEL: 'claude-sonnet-default',
      ...extraEnv,
    });
    const ctx = await buildServer({
      env,
      repository,
      inferenceRunner: runner,
    });
    servers.push(ctx);
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: `tier-${randomUUID()}@bots.local`,
      displayName: 'Tier Tester',
      passwordHash: 'not-used',
    });
    return { ctx, repository, runner, user, defaultBot };
  }

  async function runDirectTurn(
    ctx: BotsServerContext,
    userId: string,
    sessionId: string,
    content: string,
    extra: { routineModelTier?: 'fast' | 'balanced' | 'deep' | null } = {},
  ) {
    const started = await ctx.orchestrator.startChatTurn({
      userId,
      sessionId,
      content,
      ...extra,
    });
    await waitFor(
      async () =>
        (await ctx.repository.findChatRunById(started.runId!))?.status ===
        'completed',
      2_000,
    );
    return started;
  }

  it('resolves bot.modelTier on direct Thread turn, falls back when unmapped, and preserves resumeSessionId across mid-thread tier change', async () => {
    const { ctx, repository, runner, user, defaultBot } = await startTestServer({
      BOTS_LLM_TIER_FAST: 'claude-haiku-fast',
      BOTS_LLM_TIER_DEEP: 'claude-opus-deep',
    });

    // Turn 1: default (null) -> defaultModel
    await runDirectTurn(ctx, user.id, defaultBot.id, 'turn 1');
    expect(runner.requests[0]!.model).toBe('claude-sonnet-default');
    const firstSessionId = runner.sessionIds[0]!;
    expect(firstSessionId).toBeTruthy();

    // Switch to mapped tier "fast" mid-thread
    await repository.updateBot(defaultBot.id, user.id, { modelTier: 'fast' });
    await ctx.orchestrator.releaseLeasesForBot(defaultBot.id);
    await runDirectTurn(ctx, user.id, defaultBot.id, 'turn 2');
    expect(runner.requests[1]!.model).toBe('claude-haiku-fast');
    expect(runner.requests[1]!.resumeSessionId).toBe(firstSessionId);

    // Switch to unmapped tier "balanced" -> falls back to defaultModel, keeps resumeSessionId
    await repository.updateBot(defaultBot.id, user.id, { modelTier: 'balanced' });
    await ctx.orchestrator.releaseLeasesForBot(defaultBot.id);
    await runDirectTurn(ctx, user.id, defaultBot.id, 'turn 3');
    expect(runner.requests[2]!.model).toBe('claude-sonnet-default');
    expect(runner.requests[2]!.resumeSessionId).toBe(firstSessionId);

    // Switch to mapped tier "deep" -> uses deep model, keeps resumeSessionId
    await repository.updateBot(defaultBot.id, user.id, { modelTier: 'deep' });
    await ctx.orchestrator.releaseLeasesForBot(defaultBot.id);
    await runDirectTurn(ctx, user.id, defaultBot.id, 'turn 4');
    expect(runner.requests[3]!.model).toBe('claude-opus-deep');
    expect(runner.requests[3]!.resumeSessionId).toBe(firstSessionId);

    // Server-internal routineModelTier overrides bot.modelTier
    await runDirectTurn(ctx, user.id, defaultBot.id, 'turn 5 routine', {
      routineModelTier: 'fast',
    });
    expect(runner.requests[4]!.model).toBe('claude-haiku-fast');
  });

  it('supports modelTier in update_self_bot, create_bot, list_bots, reset_self_bot, and warns on unmapped tier', async () => {
    const { ctx, repository, user, defaultBot } = await startTestServer({
      BOTS_LLM_TIER_FAST: 'claude-haiku-fast',
    });
    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository,
      registry: ctx.registry,
      modelTiers: { fast: 'claude-haiku-fast' },
    });

    // modelTier-only patch passes .refine(...) and updates to mapped tier without warning
    const fastRes = await dispatcher.invoke('update_self_bot', {
      modelTier: 'fast',
    });
    expect(fastRes.ok).toBe(true);
    expect((fastRes.data as { bot: { modelTier?: string | null } }).bot.modelTier).toBe('fast');
    expect(fastRes.message.toLowerCase()).not.toContain('not configured');

    // setting unmapped non-null tier succeeds with non-blocking warning note
    const deepRes = await dispatcher.invoke('update_self_bot', {
      modelTier: 'deep',
    });
    expect(deepRes.ok).toBe(true);
    expect((deepRes.data as { bot: { modelTier?: string | null } }).bot.modelTier).toBe('deep');
    expect(deepRes.message.toLowerCase()).toContain('not configured');

    // create_bot accepts modelTier (and warns when unmapped)
    const createdRes = await dispatcher.invoke('create_bot', {
      name: 'Deep Analyst',
      systemPrompt: 'Think deeply.',
      modelTier: 'balanced',
    });
    expect(createdRes.ok).toBe(true);
    const createdBot = (createdRes.data as { bot: { id: string; modelTier?: string | null } }).bot;
    expect(createdBot.modelTier).toBe('balanced');
    expect(createdRes.message.toLowerCase()).toContain('not configured');

    // list_bots explicit allowlist includes modelTier
    const listRes = await dispatcher.invoke('list_bots', {});
    expect(listRes.ok).toBe(true);
    const listedBots = (listRes.data as { bots: Array<{ id: string; modelTier?: string | null }> }).bots;
    expect(listedBots.find((b) => b.id === defaultBot.id)?.modelTier).toBe('deep');
    expect(listedBots.find((b) => b.id === createdBot.id)?.modelTier).toBe('balanced');

    // update_self_bot clears modelTier with explicit null
    const clearRes = await dispatcher.invoke('update_self_bot', {
      modelTier: null,
    });
    expect(clearRes.ok).toBe(true);
    expect((clearRes.data as { bot: { modelTier?: string | null } }).bot.modelTier).toBeNull();
    expect(clearRes.message.toLowerCase()).not.toContain('not configured');

    // reset_self_bot clears modelTier back to null
    await dispatcher.invoke('update_self_bot', { modelTier: 'fast' });
    const resetRes = await dispatcher.invoke('reset_self_bot', {
      confirmReset: true,
    });
    expect(resetRes.ok).toBe(true);
    expect((resetRes.data as { bot: { modelTier?: string | null } }).bot.modelTier).toBeNull();
  });
});

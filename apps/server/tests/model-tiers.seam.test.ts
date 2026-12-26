import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import { evaluateModelTierPreflight } from '../src/orchestrator/model-tiers.js';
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
  private readonly onTurnQueue: Array<(request: InferenceRunRequest) => Promise<void>> = [];

  queueBeforeComplete(fn: (request: InferenceRunRequest) => Promise<void>): void {
    this.onTurnQueue.push(fn);
  }

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    const sessionId = request.resumeSessionId ?? `sdk-sess-${randomUUID()}`;
    this.sessionIds.push(sessionId);
    yield { type: 'session_id', sessionId };
    const beforeComplete = this.onTurnQueue.shift();
    if (beforeComplete) {
      await beforeComplete(request);
    }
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

  it('propagates routineModelTier across multi-responder Group relay steps', async () => {
    const { ctx, repository, runner, user, defaultBot } = await startTestServer({
      BOTS_LLM_TIER_FAST: 'claude-haiku-fast',
      BOTS_LLM_TIER_BALANCED: 'claude-sonnet-balanced',
      BOTS_LLM_TIER_DEEP: 'claude-opus-deep',
    });

    await repository.updateBot(defaultBot.id, user.id, { modelTier: 'deep' });
    const { bot: balancedBot } = await repository.createDerivedBot({
      userId: user.id,
      name: 'Balanced Bot',
      systemPrompt: 'Respond concisely.',
      modelTier: 'balanced',
    });
    const { bot: defaultTierBot } = await repository.createDerivedBot({
      userId: user.id,
      name: 'Default Tier Bot',
      systemPrompt: 'Respond concisely.',
    });
    const group = await repository.createGroup({
      userId: user.id,
      name: 'Tier Relay Group',
      memberBotIds: [defaultBot.id, balancedBot.id, defaultTierBot.id],
    });

    // When routineModelTier is null, each responder resolves its own bot.modelTier
    const nullRun = await ctx.orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'relay with null override',
      mentionAll: true,
      routineModelTier: null,
    });
    await waitFor(
      async () =>
        (await ctx.repository.findChatRunById(nullRun.runId!))?.status ===
        'completed',
      2_000,
    );
    expect(runner.requests).toHaveLength(3);
    expect(runner.requests.map((r) => [r.bot.id, r.model])).toEqual([
      [defaultBot.id, 'claude-opus-deep'],
      [balancedBot.id, 'claude-sonnet-balanced'],
      [defaultTierBot.id, 'claude-sonnet-default'],
    ]);

    // When routineModelTier is 'fast', every responder resolves 'fast'
    const fastRun = await ctx.orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'relay with fast override',
      mentionAll: true,
      routineModelTier: 'fast',
    });
    await waitFor(
      async () =>
        (await ctx.repository.findChatRunById(fastRun.runId!))?.status ===
        'completed',
      2_000,
    );
    expect(runner.requests).toHaveLength(6);
    expect(runner.requests.slice(3).map((r) => [r.bot.id, r.model])).toEqual([
      [defaultBot.id, 'claude-haiku-fast'],
      [balancedBot.id, 'claude-haiku-fast'],
      [defaultTierBot.id, 'claude-haiku-fast'],
    ]);
  });

  it('keeps routineModelTier across continueAfterApply continuations on both Thread and Group', async () => {
    const { ctx, repository, runner, user, defaultBot } = await startTestServer({
      BOTS_LLM_TIER_FAST: 'claude-haiku-fast',
      BOTS_LLM_TIER_DEEP: 'claude-opus-deep',
    });

    await repository.updateBot(defaultBot.id, user.id, { modelTier: 'deep' });

    // 1. Thread continuation keeps routineModelTier='fast'
    runner.queueBeforeComplete(async (req) => {
      await req.selfConfigTools.invoke('update_self_bot', {
        description: 'updated by thread routine',
        continueAfterApply: true,
      });
    });
    await ctx.orchestrator.startChatTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'thread routine with continuation',
      routineModelTier: 'fast',
    });
    await waitFor(async () => runner.requests.length === 2, 2_000);
    expect(runner.requests[0]!.model).toBe('claude-haiku-fast');
    expect(runner.requests[1]!.model).toBe('claude-haiku-fast');

    // 2. Group continuation keeps routineModelTier='fast'
    const group = await repository.createGroup({
      userId: user.id,
      name: 'Continuation Relay Group',
      memberBotIds: [defaultBot.id],
    });
    runner.queueBeforeComplete(async (req) => {
      await req.selfConfigTools.invoke('update_self_bot', {
        description: 'updated by group routine',
        continueAfterApply: true,
      });
    });
    await ctx.orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'group routine with continuation',
      mentionBotIds: [defaultBot.id],
      routineModelTier: 'fast',
    });
    await waitFor(async () => runner.requests.length === 4, 2_000);
    expect(runner.requests[2]!.model).toBe('claude-haiku-fast');
    expect(runner.requests[3]!.model).toBe('claude-haiku-fast');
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

  it('warns on capability-warned mapped tiers for legacy modelTiers-only callers and adds fallback capability warnings when modelTierPreflight is provided', async () => {
    const { ctx, repository, user, defaultBot } = await startTestServer();
    const mappedTiers = {
      fast: 'deepseek-r1',
      balanced: 'o1-mini',
      deep: 'text-embedding-3-large',
    };

    // Legacy modelTiers-only dispatcher: mapped capability warnings work, unmapped stays narrowed to not configured
    const legacyDispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository,
      registry: ctx.registry,
      modelTiers: { fast: mappedTiers.fast, balanced: mappedTiers.balanced },
    });

    const visionWarn = await legacyDispatcher.invoke('update_self_bot', {
      modelTier: 'fast',
    });
    expect(visionWarn.ok).toBe(true);
    expect(visionWarn.message).toContain('missing_vision');
    expect(visionWarn.message).not.toContain('missing_tool_use');

    const toolAndVisionWarn = await legacyDispatcher.invoke('create_bot', {
      name: 'Reasoning Bot',
      systemPrompt: 'Reason carefully.',
      modelTier: 'balanced',
    });
    expect(toolAndVisionWarn.ok).toBe(true);
    expect(toolAndVisionWarn.message).toContain('missing_tool_use');
    expect(toolAndVisionWarn.message).toContain('missing_vision');

    const legacyUnmapped = await legacyDispatcher.invoke('update_self_bot', {
      modelTier: 'deep',
    });
    expect(legacyUnmapped.ok).toBe(true);
    expect(legacyUnmapped.message.toLowerCase()).toContain('not configured');
    expect(legacyUnmapped.message).not.toContain('missing_vision');
    expect(legacyUnmapped.message).not.toContain('missing_tool_use');
    expect(legacyUnmapped.message).not.toContain('non_chat_model');

    // Dispatcher with modelTierPreflight: non_chat_model on mapped tier + fallback capability warnings on unmapped tier
    const preflightWithWarnedDefault = evaluateModelTierPreflight('o1-mini', {
      deep: mappedTiers.deep,
    });
    const preflightDispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository,
      registry: ctx.registry,
      modelTiers: preflightWithWarnedDefault.tiers,
      modelTierPreflight: preflightWithWarnedDefault,
    });

    const nonChatWarn = await preflightDispatcher.invoke('update_self_bot', {
      modelTier: 'deep',
    });
    expect(nonChatWarn.ok).toBe(true);
    expect(nonChatWarn.message).toContain('non_chat_model');

    const fallbackWarnUpdate = await preflightDispatcher.invoke(
      'update_self_bot',
      { modelTier: 'fast' },
    );
    expect(fallbackWarnUpdate.ok).toBe(true);
    expect(fallbackWarnUpdate.message.toLowerCase()).toContain('not configured');
    expect(fallbackWarnUpdate.message).toContain('missing_tool_use');
    expect(fallbackWarnUpdate.message).toContain('missing_vision');

    const fallbackWarnCreate = await preflightDispatcher.invoke('create_bot', {
      name: 'Fallback Bot',
      systemPrompt: 'Respond concisely.',
      modelTier: 'balanced',
    });
    expect(fallbackWarnCreate.ok).toBe(true);
    expect(fallbackWarnCreate.message.toLowerCase()).toContain('not configured');
    expect(fallbackWarnCreate.message).toContain('missing_tool_use');
    expect(fallbackWarnCreate.message).toContain('missing_vision');
  });

  it('propagates SessionOrchestrator modelTierPreflight into buildServer turn runs for update_self_bot and create_bot', async () => {
    const { ctx, runner, user, defaultBot } = await startTestServer({
      BOTS_LLM_MODEL: 'deepseek-r1',
      BOTS_LLM_TIER_FAST: 'o1-mini',
      BOTS_LLM_TIER_DEEP: 'text-embedding-3-large',
    });

    const results: Array<{ ok: boolean; message: string }> = [];
    runner.queueBeforeComplete(async (req) => {
      results.push(
        await req.selfConfigTools.invoke('update_self_bot', {
          modelTier: 'fast',
        }),
      );
      results.push(
        await req.selfConfigTools.invoke('create_bot', {
          name: 'Embed Bot',
          systemPrompt: 'Test non-chat warning.',
          modelTier: 'deep',
        }),
      );
      results.push(
        await req.selfConfigTools.invoke('update_self_bot', {
          modelTier: 'balanced',
        }),
      );
      results.push(
        await req.selfConfigTools.invoke('create_bot', {
          name: 'Unmapped Fallback Bot',
          systemPrompt: 'Test unmapped fallback warning.',
          modelTier: 'balanced',
        }),
      );
    });

    await runDirectTurn(ctx, user.id, defaultBot.id, 'configure tiers');
    expect(results).toHaveLength(4);

    // Mapped fast (o1-mini) -> missing_tool_use + missing_vision
    expect(results[0]!.ok).toBe(true);
    expect(results[0]!.message).toContain('missing_tool_use');
    expect(results[0]!.message).toContain('missing_vision');

    // Mapped deep (text-embedding-3-large) -> non_chat_model
    expect(results[1]!.ok).toBe(true);
    expect(results[1]!.message).toContain('non_chat_model');

    // Unmapped balanced falling back to deepseek-r1 -> not configured + missing_vision
    expect(results[2]!.ok).toBe(true);
    expect(results[2]!.message.toLowerCase()).toContain('not configured');
    expect(results[2]!.message).toContain('missing_vision');

    expect(results[3]!.ok).toBe(true);
    expect(results[3]!.message.toLowerCase()).toContain('not configured');
    expect(results[3]!.message).toContain('missing_vision');
  });
});

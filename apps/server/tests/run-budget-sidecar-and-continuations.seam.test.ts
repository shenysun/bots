import { randomUUID } from 'node:crypto';
import type {
  SDKMessage,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import {
  RUN_BUDGET_EXCEEDED_ERROR_CODE,
  type ChatMessageDto,
  type RunBudgetStopInfo,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { ClaudeSdkInferenceRunner } from '../src/orchestrator/claude-sdk-runner.js';
import { RunEventLog } from '../src/orchestrator/run-buffer.js';
import { EMPTY_RUN_PROJECTION } from '../src/orchestrator/run-state.js';
import { buildInterruptedTurnEntries } from '../src/orchestrator/run-transcript.js';
import { deliverSettledSessionMessages } from '../src/orchestrator/session-messages.js';
import { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { resolveSessionScope } from '../src/orchestrator/session-scope.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { projectTranscriptToMessages } from '../src/transcript/projection.js';
import {
  BotsSessionStore,
  HOST_TRANSCRIPT_PROJECT_KEY,
} from '../src/transcript/session-store.js';
import { buildTurnRunTrace } from '../src/transcript/tool-target.js';
import {
  appendTurnTrace,
  buildTurnTraceRecord,
  loadTurnTraces,
} from '../src/transcript/turn-traces.js';
import { tick, waitFor } from './support/async.js';
import {
  createCapturingRegistry,
  makeFakeQuery,
  silentLogger,
} from './support/run-budget-test-helpers.js';

describe('Ticket #210: zero-tool & partial-tool transcript + sidecar reload survival', () => {
  it('appends a deterministic empty assistant entry for zero-text zero-tool budget stop and reloads runTrace.budgetStop', async () => {
    const repo = new InMemoryBotsRepository();
    const user = await repo.createUserWithDefaultBot({
      email: 'slice1-zero@example.com',
      passwordHash: 'hash',
      displayName: 'Slice1',
    });
    const bot = user.defaultBot;
    const sdkSessionId = 'sdk-zero-tool-1';
    await repo.updateBotSdkSessionId(bot.id, user.user.id, sdkSessionId);

    const store = new BotsSessionStore(repo);
    const assistantEntryId = 'assistant-zero-tool-uuid';
    const budgetStop: RunBudgetStopInfo = {
      reason: 'spend_cap',
      stepsUsed: 0,
      spendCapUsd: 0.25,
      estimatedCostUsd: 0.26,
      summary: 'Stopped after reaching spend cap ($0.25) (estimated $0.2600).',
    };

    const entries = buildInterruptedTurnEntries({
      content: 'Write an expensive novel',
      userMessageId: 'user-msg-1',
      transcript: [],
      baselineEntryCount: 0,
      projection: EMPTY_RUN_PROJECTION,
      forceAssistantEntryId: assistantEntryId,
      now: new Date('2026-12-26T08:00:00.000Z'),
    });

    expect(entries).toHaveLength(2);
    expect(entries[0]!.type).toBe('user');
    expect(entries[1]!.type).toBe('assistant');
    expect(entries[1]!.uuid).toBe(assistantEntryId);
    expect(entries[1]!.message).toEqual({ role: 'assistant', content: [] });

    await store.append(
      { projectKey: HOST_TRANSCRIPT_PROJECT_KEY, sessionId: sdkSessionId },
      entries,
    );

    const runTrace = buildTurnRunTrace(
      [],
      '2026-12-26T07:59:59.000Z',
      '2026-12-26T08:00:00.000Z',
      budgetStop,
    );
    expect(runTrace?.budgetStop).toEqual(budgetStop);

    await appendTurnTrace(
      repo,
      bot.id,
      buildTurnTraceRecord('run-zero-1', [], runTrace, assistantEntryId),
    );

    const loaded = await loadTurnTraces(repo, bot.id);
    expect(loaded.budgetStopByAssistantMessageId.get(assistantEntryId)).toEqual(
      budgetStop,
    );

    const scope = await resolveSessionScope(repo, bot.id, user.user.id);
    expect(scope).not.toBeNull();
    let delivered: ChatMessageDto[] = [];
    await deliverSettledSessionMessages(
      {
        repository: repo,
        sessionStore: store,
        runLog: new RunEventLog(100),
        activeRunOf: () => undefined,
      },
      bot.id,
      scope!,
      (msgs) => {
        delivered = msgs;
      },
    );

    expect(delivered).toHaveLength(2);
    expect(delivered[0]!.role).toBe('user');
    expect(delivered[1]!.role).toBe('assistant');
    expect(delivered[1]!.id).toBe(assistantEntryId);
    expect(delivered[1]!.content).toBe('');
    expect(delivered[1]!.toolCalls).toBeUndefined();
    expect(delivered[1]!.runTrace?.budgetStop).toEqual(budgetStop);
  });

  it('closes orphaned tool_use blocks already written in transcript (even if missing from projection) and binds budgetStop to first assistant entry UUID', () => {
    const existing: SessionStoreEntry[] = [
      {
        type: 'user',
        uuid: 'u-1',
        timestamp: '2026-12-26T08:00:00.000Z',
        message: { role: 'user', content: 'Run commands' },
      },
      {
        type: 'assistant',
        uuid: 'a-first',
        timestamp: '2026-12-26T08:00:01.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Step 1' },
            { type: 'tool_use', id: 'tu-1', name: 'shell', input: { command: 'ls' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u-tr-1',
        timestamp: '2026-12-26T08:00:02.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-1', content: 'ok', is_error: false },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-second',
        timestamp: '2026-12-26T08:00:03.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu-2', name: 'shell', input: { command: 'pwd' } },
          ],
        },
      },
    ];

    const appended = buildInterruptedTurnEntries({
      content: 'Run commands',
      userMessageId: 'u-1',
      transcript: existing,
      baselineEntryCount: 0,
      projection: {
        ...EMPTY_RUN_PROJECTION,
        content: 'Step 1',
        toolCalls: [
          {
            id: 'tu-1',
            name: 'shell',
            status: 'completed',
            summary: 'shell: ls',
            output: 'ok',
          },
        ],
      },
      forceAssistantEntryId: 'unused-fallback-id',
      now: new Date('2026-12-26T08:00:04.000Z'),
    });

    expect(appended).toHaveLength(1);
    expect(appended[0]!.type).toBe('user');
    const blocks = (appended[0]!.message as { content: Array<Record<string, unknown>> })
      .content;
    expect(blocks).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'tu-2',
        content: '[Stopped by user]',
        is_error: true,
      },
    ]);

    const budgetStop: RunBudgetStopInfo = {
      reason: 'step_cap',
      stepsUsed: 1,
      stepCap: 1,
      summary: 'Stopped after reaching step cap (1/1 tool calls).',
    };
    const projected = projectTranscriptToMessages([...existing, ...appended], {
      budgetStopByAssistantMessageId: new Map([['a-first', budgetStop]]),
    });
    expect(projected).toHaveLength(2);
    expect(projected[1]!.id).toBe('a-first');
    expect(projected[1]!.toolCalls?.map((t) => t.id)).toEqual(['tu-1', 'tu-2']);
    expect(projected[1]!.toolCalls?.[1]!.status).toBe('cancelled');
    expect(projected[1]!.runTrace?.budgetStop).toEqual(budgetStop);
  });
});

describe('Ticket #210: zero-text zero-tool error_max_budget_usd stop survives reload', () => {
  const disposables: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()!();
    }
  });

  it('persists empty assistant entry + sidecar on zero-text zero-tool error_max_budget_usd and survives reload', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'slice4-spend@example.com',
      passwordHash: 'hash',
      displayName: 'SpendTester',
    });
    await repo.updateBot(defaultBot.id, user.id, { maxSpendUsd: 0.25 });

    const sessionStore = new BotsSessionStore(repo);
    const { registry, frames } = createCapturingRegistry();
    let observedMaxBudgetUsd: number | undefined;

    const runner = new ClaudeSdkInferenceRunner(
      {},
      makeFakeQuery(async function* (options) {
        observedMaxBudgetUsd = options.maxBudgetUsd;
        yield {
          type: 'result',
          subtype: 'error_max_budget_usd',
          is_error: true,
          num_turns: 1,
          total_cost_usd: 0.26,
          errors: ['Exceeded maxBudgetUsd'],
          session_id: 'sdk-zero-spend',
        } as unknown as SDKMessage;
      }),
    );

    const orchestrator = new SessionOrchestrator({
      repository: repo,
      sessionStore,
      runner,
      registry,
      model: 'claude-sonnet-4-6',
      logger: silentLogger,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 5_000,
      staleThresholdMs: 30_000,
      sweepIntervalMs: 60_000,
      bufferRetentionMs: 60_000,
    });
    disposables.push(() => orchestrator.dispose());

    const started = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Super expensive prompt',
    });

    await waitFor(() => frames.some((f) => f.event === 'chat.run.cancelled'));
    expect(observedMaxBudgetUsd).toBe(0.25);

    const cancelled = frames.find((f) => f.event === 'chat.run.cancelled')!;
    const stop = cancelled.payload.budgetStop as RunBudgetStopInfo;
    const msg = cancelled.payload.message as ChatMessageDto;
    expect(stop.reason).toBe('spend_cap');
    expect(stop.stepsUsed).toBe(0);
    expect(stop.spendCapUsd).toBe(0.25);
    expect(stop.estimatedCostUsd).toBe(0.26);
    expect(msg.content).toBe('');
    expect(msg.toolCalls).toBeUndefined();
    expect(msg.runTrace?.budgetStop).toEqual(stop);

    const runRec = await repo.findChatRunById(started.runId!);
    expect(runRec?.status).toBe('cancelled');
    expect(runRec?.errorCode).toBe(RUN_BUDGET_EXCEEDED_ERROR_CODE);

    let reloaded: ChatMessageDto[] = [];
    await orchestrator.deliverSessionMessages(defaultBot.id, user.id, (msgs) => {
      reloaded = msgs;
    });
    expect(reloaded).toHaveLength(2);
    expect(reloaded[0]!.role).toBe('user');
    expect(reloaded[1]!.role).toBe('assistant');
    expect(reloaded[1]!.id).toBe(msg.id);
    expect(reloaded[1]!.content).toBe('');
    expect(reloaded[1]!.runTrace?.budgetStop).toEqual(stop);
  });
});

describe('Ticket #210: budget lock, continueAfterApply suppression, routineBudget propagation & app.ts wiring', () => {
  const disposables: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()!();
    }
  });

  it('locks effective budget at turn start and suppresses continueAfterApply on budget stop', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'slice5-suppress@example.com',
      passwordHash: 'hash',
      displayName: 'SuppressTester',
    });
    await repo.updateBot(defaultBot.id, user.id, { maxSteps: 1 });

    const sessionStore = new BotsSessionStore(repo);
    const { registry, frames } = createCapturingRegistry();
    const approvalCoordinator = new ApprovalCoordinator({ approvalTimeoutMs: 10_000 });
    disposables.push(() => approvalCoordinator.dispose());

    let turnCount = 0;
    const runner: InferenceRunner = {
      async *runTurn(request: InferenceRunRequest) {
        turnCount += 1;
        await request.selfConfigTools.invoke('update_self_bot', {
          description: 'Updated mid-turn',
          continueAfterApply: true,
        });
        await repo.updateBot(defaultBot.id, user.id, { maxSteps: 50 });

        const guard = request.runBudgetGuard!;
        expect(guard.effectiveMaxSteps).toBe(1);
        const first = await guard.beforeToolUse({
          toolName: 'shell',
          toolInput: { command: 'step-1' },
          toolUseId: 'tu-lock-1',
        });
        expect(first.allow).toBe(true);

        const second = await guard.beforeToolUse({
          toolName: 'shell',
          toolInput: { command: 'step-2' },
          toolUseId: 'tu-lock-2',
        });
        expect(second.allow).toBe(false);
        yield {
          type: 'budget_stopped',
          budgetStop: second.stopInfo!,
        };
      },
    };

    const orchestrator = new SessionOrchestrator({
      repository: repo,
      sessionStore,
      runner,
      registry,
      model: 'claude-sonnet-4-6',
      logger: silentLogger,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 5_000,
      staleThresholdMs: 30_000,
      sweepIntervalMs: 60_000,
      bufferRetentionMs: 60_000,
      approvalCoordinator,
    });
    disposables.push(() => orchestrator.dispose());

    const started = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Update and run tools',
    });

    await waitFor(() => approvalCoordinator.listPendingByUser(user.id).length === 1);
    const pending = approvalCoordinator.listPendingByUser(user.id)[0]!;
    approvalCoordinator.resolveApproval({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: started.runId!,
      approvalId: pending.approvalId,
      decision: 'deny',
    });

    await waitFor(
      () =>
        frames.some((f) => f.event === 'chat.run.cancelled') &&
        !orchestrator.hasActiveLease(defaultBot.id),
    );
    // Drain post-settlement microtasks and any continuation claim/launch turn deterministically.
    await tick();
    await tick();
    expect(turnCount).toBe(1);
    expect(frames.filter((f) => f.event === 'chat.run.started')).toHaveLength(1);
  });

  it('propagates routineBudget into normal continueAfterApply and setup_connector continuations', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'slice5-routine-cont@example.com',
      passwordHash: 'hash',
      displayName: 'RoutineCont',
    });
    await repo.setRoutineWriteGuardEnabled(user.id, false);

    const sessionStore = new BotsSessionStore(repo);
    const { registry, frames } = createCapturingRegistry();

    const observedBudgets: Array<{
      prompt: string;
      maxSteps: number;
      maxSpendUsd: number | null;
    }> = [];

    const runner: InferenceRunner = {
      async *runTurn(request: InferenceRunRequest) {
        observedBudgets.push({
          prompt: request.userMessage,
          maxSteps: request.runBudgetGuard!.effectiveMaxSteps,
          maxSpendUsd: request.runBudgetGuard!.maxSpendUsd,
        });
        if (observedBudgets.length === 1) {
          await request.selfConfigTools.invoke('update_self_bot', {
            description: 'Routine self-config update',
            continueAfterApply: true,
          });
        } else if (observedBudgets.length === 2) {
          await request.selfConfigTools.invoke('setup_connector', {
            name: 'Linear',
            transport: 'http',
            url: 'https://mcp.linear.app/sse',
            authType: 'headers',
          });
        }
        yield {
          type: 'completed',
          message: {
            id: randomUUID(),
            role: 'assistant',
            content: `Turn ${observedBudgets.length} done`,
            createdAt: new Date().toISOString(),
          },
        };
      },
    };

    const orchestrator = new SessionOrchestrator({
      repository: repo,
      sessionStore,
      runner,
      registry,
      model: 'claude-sonnet-4-6',
      logger: silentLogger,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 5_000,
      staleThresholdMs: 30_000,
      sweepIntervalMs: 60_000,
      bufferRetentionMs: 60_000,
      runBudgetDefaults: {
        interactiveMaxSteps: 50,
        interactiveMaxSpendUsd: null,
        routineMaxSteps: 20,
        routineMaxSpendUsd: 1,
      },
    });
    disposables.push(() => orchestrator.dispose());

    await orchestrator.startRoutineTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Nightly routine',
      routineMeta: {
        routineId: 'routine-1',
        routineName: 'Nightly',
        triggerKind: 'schedule',
      },
      routineBudget: { maxSteps: 7, maxSpendUsd: 0.45 },
    });

    await waitFor(() => frames.filter((f) => f.event === 'chat.run.completed').length === 2);

    const triggered = await orchestrator.triggerConnectorSetupContinuation({
      userId: user.id,
      sessionId: defaultBot.id,
      botId: defaultBot.id,
      connectorName: 'Linear',
    });
    expect(triggered).toBe(true);
    await waitFor(() => frames.filter((f) => f.event === 'chat.run.completed').length === 3);

    expect(observedBudgets).toHaveLength(3);
    for (const entry of observedBudgets) {
      expect(entry.maxSteps).toBe(7);
      expect(entry.maxSpendUsd).toBe(0.45);
    }
  });

  it('wires ServerEnv budget defaults into SessionOrchestrator via buildServer', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'slice5-env@example.com',
      passwordHash: 'hash',
      displayName: 'EnvTester',
    });

    const observed: Array<{ maxSteps: number; maxSpendUsd: number | null }> = [];
    const runner: InferenceRunner = {
      async *runTurn(request: InferenceRunRequest) {
        observed.push({
          maxSteps: request.runBudgetGuard!.effectiveMaxSteps,
          maxSpendUsd: request.runBudgetGuard!.maxSpendUsd,
        });
        yield {
          type: 'completed',
          message: {
            id: randomUUID(),
            role: 'assistant',
            content: 'ok',
            createdAt: new Date().toISOString(),
          },
        };
      },
    };

    const env = parseServerEnv({
      NODE_ENV: 'test',
      SESSION_SECRET: 'test-secret-0123456789abcdef',
      BOTS_RUN_INTERACTIVE_MAX_STEPS: '12',
      BOTS_RUN_INTERACTIVE_MAX_SPEND_USD: '2.5',
      BOTS_RUN_ROUTINE_MAX_STEPS: '9',
      BOTS_RUN_ROUTINE_MAX_SPEND_USD: '0.75',
    });

    const server = await buildServer({
      env,
      repository: repo,
      inferenceRunner: runner,
      disableChannelStartup: true,
      disableDigestStartup: true,
    });
    disposables.push(() => server.app.close());

    await server.orchestrator.startChatTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Interactive hello',
    });
    await waitFor(() => observed.length === 1);
    expect(observed[0]).toEqual({ maxSteps: 12, maxSpendUsd: 2.5 });

    await server.orchestrator.startRoutineTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Routine hello',
      routineMeta: {
        routineId: 'r-env',
        routineName: 'EnvRoutine',
        triggerKind: 'schedule',
      },
    });
    await waitFor(() => observed.length === 2);
    expect(observed[1]).toEqual({ maxSteps: 9, maxSpendUsd: 0.75 });
  });
});

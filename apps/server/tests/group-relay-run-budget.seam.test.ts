import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  RUN_BUDGET_EXCEEDED_ERROR_CODE,
  RUN_LOOP_DETECTED_ERROR_CODE,
  type ChatMessageDto,
  type RunBudgetStopInfo,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { ClaudeSdkInferenceRunner } from '../src/orchestrator/claude-sdk-runner.js';
import {
  SessionOrchestrator,
  type SessionOrchestratorOptions,
} from '../src/orchestrator/session-orchestrator.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { BotsSessionStore } from '../src/transcript/session-store.js';
import { waitFor } from './support/async.js';
import {
  callPostToolHook,
  callPreToolHook,
  createCapturingRegistry,
  makeFakeQuery,
  silentLogger,
} from './support/run-budget-test-helpers.js';

function textAndResult(
  sdkSessionId: string,
  text: string,
  totalCostUsd: number,
  numTurns = 1,
): SDKMessage[] {
  return [
    {
      type: 'assistant',
      session_id: sdkSessionId,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    } as unknown as SDKMessage,
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: numTurns,
      total_cost_usd: totalCostUsd,
      session_id: sdkSessionId,
    } as unknown as SDKMessage,
  ];
}

function spendErrorResult(sdkSessionId: string, totalCostUsd: number): SDKMessage {
  return {
    type: 'result',
    subtype: 'error_max_budget_usd',
    is_error: true,
    num_turns: 1,
    total_cost_usd: totalCostUsd,
    errors: ['Max budget exceeded'],
    session_id: sdkSessionId,
  } as unknown as SDKMessage;
}

describe('Ticket #211: Group Relay shared Run Budget ledger & zero-tool persistence', () => {
  const disposables: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()!();
    }
  });

  async function seedGroupFixture() {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'group-budget@example.com',
      passwordHash: 'hash',
      displayName: 'GroupTester',
    });
    const { bot: botA } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Alpha',
      description: 'First responder',
      avatar: 'bot',
      systemPrompt: 'You are Alpha.',
      maxSteps: 10,
      maxSpendUsd: 0.8,
    });
    const { bot: botB } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Beta',
      description: 'Second responder',
      avatar: 'code',
      systemPrompt: 'You are Beta.',
      maxSteps: 3,
      maxSpendUsd: 0.5,
    });
    const { bot: botC } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Gamma',
      description: 'Third responder (inherits)',
      avatar: 'sparkles',
      systemPrompt: 'You are Gamma.',
      maxSteps: null,
      maxSpendUsd: null,
    });
    const group = await repo.createGroup({
      userId: user.id,
      name: 'Budget Squad',
      description: 'Multi-bot budget test',
      memberBotIds: [defaultBot.id, botA.id, botB.id, botC.id],
    });
    return { repo, user, defaultBot, botA, botB, botC, group };
  }

  function createOrchestrator(
    repo: InMemoryBotsRepository,
    runner: ClaudeSdkInferenceRunner,
    registry: SessionOrchestratorOptions['registry'],
    extra: Partial<SessionOrchestratorOptions> = {},
  ): SessionOrchestrator {
    const orchestrator = new SessionOrchestrator({
      repository: repo,
      sessionStore: new BotsSessionStore(repo),
      runner,
      registry,
      model: 'claude-sonnet-4-6',
      logger: silentLogger,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 5_000,
      staleThresholdMs: 30_000,
      sweepIntervalMs: 60_000,
      bufferRetentionMs: 60_000,
      ...extra,
    });
    disposables.push(() => orchestrator.dispose());
    return orchestrator;
  }

  it('locks the minimum non-null cap across selected responders, falls back to defaults when all inherit, and honors routineBudget', async () => {
    const { repo, user, botA, botB, botC, group } = await seedGroupFixture();
    const { registry, frames } = createCapturingRegistry();
    const observedMaxBudgets: Array<number | undefined> = [];
    let callIndex = 0;

    const runner = new ClaudeSdkInferenceRunner(
      {},
      makeFakeQuery(async function* (options: Options) {
        callIndex += 1;
        observedMaxBudgets.push(options.maxBudgetUsd);
        const sdkSessionId = `sdk-group-lock-${callIndex}`;

        if (callIndex === 1) {
          // Mutate botB mid-run — locked Group budget must NOT change for step 2.
          await repo.updateBot(botB.id, user.id, { maxSteps: 99, maxSpendUsd: 9.99 });
        }
        if (callIndex === 1 || callIndex === 2) {
          for (let step = 1; step <= 2; step += 1) {
            const toolUseId = `tu-${callIndex}-${step}`;
            const pre = await callPreToolHook(options, {
              sessionId: sdkSessionId,
              toolName: 'shell',
              toolInput: { step: `${callIndex}-${step}` },
              toolUseId,
            });
            if ('continue' in pre && !pre.continue) return;
            await callPostToolHook(options, {
              sessionId: sdkSessionId,
              toolName: 'shell',
              toolUseId,
            });
          }
        }
        for (const msg of textAndResult(sdkSessionId, `Reply ${callIndex}`, 0.05)) {
          yield msg;
        }
      }),
    );

    const orchestrator = createOrchestrator(repo, runner, registry, {
      runBudgetDefaults: {
        interactiveMaxSteps: 40,
        interactiveMaxSpendUsd: 2.5,
        routineMaxSteps: 12,
        routineMaxSpendUsd: 0.75,
      },
    });

    // 1) Interactive [botA (10/$0.80), botB (3/$0.50)] locks min cap (3 steps, $0.50).
    const first = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'Run alpha then beta',
      mentionBotIds: [botA.id, botB.id],
    });
    await waitFor(() =>
      frames.some((f) => f.event === 'chat.run.cancelled' && f.payload.runId === first.runId),
    );
    expect(observedMaxBudgets[0]).toBe(0.5);
    expect(observedMaxBudgets[1]).toBe(0.45);
    const cancelled = frames.find(
      (f) => f.event === 'chat.run.cancelled' && f.payload.runId === first.runId,
    )!;
    const stop = cancelled.payload.budgetStop as RunBudgetStopInfo;
    expect(stop).toMatchObject({ reason: 'step_cap', stepsUsed: 3, stepCap: 3 });

    // 2) Interactive [botC (null/null)] falls back to interactive server defaults ($2.50).
    const second = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'Only gamma',
      mentionBotIds: [botC.id],
    });
    await waitFor(() =>
      frames.some((f) => f.event === 'chat.run.completed' && f.payload.runId === second.runId),
    );
    expect(observedMaxBudgets[2]).toBe(2.5);

    // 3) Routine-triggered Group turn with explicit routineBudget uses routineBudget ($0.35).
    const third = await orchestrator.startRoutineTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'Routine check',
      mentionBotIds: [botA.id, botC.id],
      routineMeta: {
        routineId: 'rt-1',
        routineName: 'Daily Group Check',
        triggerKind: 'schedule',
        triggeredAt: new Date().toISOString(),
      },
      routineBudget: { maxSteps: 6, maxSpendUsd: 0.35 },
    });
    await third.done;
    expect(observedMaxBudgets[3]).toBe(0.35);
    expect(observedMaxBudgets[4]).toBe(0.3);

    // 4) Routine-triggered Group turn with null routineBudget & inheriting responder uses routine defaults ($0.75).
    const fourth = await orchestrator.startRoutineTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'Routine default check',
      mentionBotIds: [botC.id],
      routineMeta: {
        routineId: 'rt-2',
        routineName: 'Default Routine Check',
        triggerKind: 'schedule',
        triggeredAt: new Date().toISOString(),
      },
      routineBudget: { maxSteps: null, maxSpendUsd: null },
    });
    await fourth.done;
    expect(observedMaxBudgets[5]).toBe(0.75);
  });

  it('accumulates query-local USD spend across responders and halts cleanly with spend_cap before launching responder i + 1', async () => {
    const { repo, user, botA, botB, botC, group } = await seedGroupFixture();
    const { registry, frames } = createCapturingRegistry();
    const observedMaxBudgets: Array<number | undefined> = [];
    let callIndex = 0;

    const runner = new ClaudeSdkInferenceRunner(
      {},
      makeFakeQuery(async function* (options: Options) {
        callIndex += 1;
        observedMaxBudgets.push(options.maxBudgetUsd);
        const sdkSessionId = `sdk-group-spend-${callIndex}`;

        if (callIndex === 1 || callIndex === 2) {
          const toolUseId = `tu-spend-${callIndex}`;
          await callPreToolHook(options, {
            sessionId: sdkSessionId,
            toolName: 'shell',
            toolInput: { step: callIndex },
            toolUseId,
          });
          await callPostToolHook(options, { sessionId: sdkSessionId, toolName: 'shell', toolUseId });
          const cost = callIndex === 1 ? 0.3 : 0.2;
          for (const msg of textAndResult(sdkSessionId, `Step ${callIndex} spent $${cost}`, cost, 2)) {
            yield msg;
          }
          return;
        }
        if (callIndex === 3) {
          for (const msg of textAndResult(sdkSessionId, 'Alpha round 2.', 0.3)) yield msg;
          return;
        }
        if (callIndex === 4) {
          yield spendErrorResult(sdkSessionId, 0.21);
        }
      }),
    );

    const orchestrator = createOrchestrator(repo, runner, registry);

    // Subcase A: Exhaustion after responder 2 halts cleanly before launching botC.
    const run1 = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'Three bots work together',
      mentionBotIds: [botA.id, botB.id, botC.id],
    });
    await waitFor(() =>
      frames.some((f) => f.event === 'chat.run.cancelled' && f.payload.runId === run1.runId),
    );
    expect(callIndex).toBe(2); // botC was NEVER launched
    expect(observedMaxBudgets).toEqual([0.5, 0.2]);

    const cancelled1 = frames.find(
      (f) => f.event === 'chat.run.cancelled' && f.payload.runId === run1.runId,
    )!;
    const stop1 = cancelled1.payload.budgetStop as RunBudgetStopInfo;
    const msg1 = cancelled1.payload.message as ChatMessageDto;
    expect(stop1).toMatchObject({
      reason: 'spend_cap',
      stepsUsed: 2,
      stepCap: 3,
      spendCapUsd: 0.5,
      estimatedCostUsd: 0.5,
    });
    expect(msg1.senderBotId).toBe(botB.id);
    expect(msg1.runTrace?.budgetStop).toEqual(stop1);

    const runRecord1 = await repo.findChatRunById(run1.runId!);
    expect(runRecord1?.status).toBe('cancelled');
    expect(runRecord1?.errorCode).toBe(RUN_BUDGET_EXCEEDED_ERROR_CODE);
    expect(runRecord1?.errorMessage).toBe(stop1.summary);
    expect(orchestrator.hasActiveLease(group.id)).toBe(false);

    let reloaded1: ChatMessageDto[] = [];
    await orchestrator.deliverSessionMessages(group.id, user.id, (msgs) => {
      reloaded1 = msgs;
    });
    expect(reloaded1).toHaveLength(3);
    expect(reloaded1[1]?.senderBotId).toBe(botA.id);
    expect(reloaded1[2]).toMatchObject({
      id: msg1.id,
      senderBotId: botB.id,
      runTrace: { budgetStop: stop1 },
    });

    // Subcase B: Responder 2 hits SDK error_max_budget_usd -> cumulative Group spend ($0.51 / $0.50).
    const run2 = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'Second spend test',
      mentionBotIds: [botA.id, botB.id, botC.id],
    });
    await waitFor(() =>
      frames.some((f) => f.event === 'chat.run.cancelled' && f.payload.runId === run2.runId),
    );
    expect(callIndex).toBe(4); // botC still NEVER launched
    expect(observedMaxBudgets.slice(2)).toEqual([0.5, 0.2]);
    const cancelled2 = frames.find(
      (f) => f.event === 'chat.run.cancelled' && f.payload.runId === run2.runId,
    )!;
    expect(cancelled2.payload.budgetStop).toMatchObject({
      reason: 'spend_cap',
      spendCapUsd: 0.5,
      estimatedCostUsd: 0.51,
    });
  });

  it('persists zero-text, zero-tool Group budget and loop stops with State-before-Broadcast and survives reload', async () => {
    const { repo, user, botA, botB, group } = await seedGroupFixture();
    const { registry, frames } = createCapturingRegistry();

    let runStatusAtBroadcast: string | undefined;
    let runErrorCodeAtBroadcast: string | null | undefined;
    let leaseActiveAtBroadcast: boolean | undefined;
    let persistedCountAtBroadcast: number | undefined;
    let callIndex = 0;

    const runner = new ClaudeSdkInferenceRunner(
      {},
      makeFakeQuery(async function* (options: Options) {
        callIndex += 1;
        const sdkSessionId = `sdk-group-zero-${callIndex}`;
        if (callIndex === 1) {
          yield spendErrorResult(sdkSessionId, 0.52);
          return;
        }
        for (let i = 1; i <= 3; i += 1) {
          const pre = await callPreToolHook(options, {
            sessionId: sdkSessionId,
            toolName: 'shell',
            toolInput: { attempt: i },
            toolUseId: `tu-loop-${i}`,
          });
          if ('continue' in pre && !pre.continue) return;
          await callPostToolHook(options, {
            sessionId: sdkSessionId,
            toolName: 'shell',
            toolUseId: `tu-loop-${i}`,
            isError: true,
          });
        }
      }),
    );

    const wrappingRegistry = {
      ...registry,
      broadcastFrame: (
        userId: string,
        frame: Parameters<typeof registry.broadcastFrame>[1],
      ) => {
        if (frame.event === 'chat.run.cancelled' && callIndex === 1) {
          const payload = frame.payload as { runId: string };
          void repo.findChatRunById(payload.runId).then((rec) => {
            runStatusAtBroadcast = rec?.status;
            runErrorCodeAtBroadcast = rec?.errorCode;
          });
          leaseActiveAtBroadcast = orchestrator.hasActiveLease(group.id);
          void repo
            .loadTranscriptEntries({ sessionId: group.id, subpath: 'group-messages' })
            .then((entries) => {
              persistedCountAtBroadcast = entries?.length ?? 0;
            });
        }
        registry.broadcastFrame(userId, frame);
      },
    } as typeof registry;

    const orchestrator = createOrchestrator(repo, runner, wrappingRegistry, {
      loopThresholds: { consecutiveErrorThreshold: 2 },
    });

    // 1) Zero-text, zero-tool spend_cap stop
    const first = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'Zero output spend stop',
      mentionBotIds: [botA.id, botB.id],
    });
    await waitFor(() =>
      frames.some((f) => f.event === 'chat.run.cancelled' && f.payload.runId === first.runId),
    );
    await waitFor(
      () => runStatusAtBroadcast !== undefined && persistedCountAtBroadcast !== undefined,
    );

    expect(runStatusAtBroadcast).toBe('cancelled');
    expect(runErrorCodeAtBroadcast).toBe(RUN_BUDGET_EXCEEDED_ERROR_CODE);
    expect(leaseActiveAtBroadcast).toBe(false);
    expect(persistedCountAtBroadcast).toBe(2);

    const cancelled1 = frames.find(
      (f) => f.event === 'chat.run.cancelled' && f.payload.runId === first.runId,
    )!;
    const stop1 = cancelled1.payload.budgetStop as RunBudgetStopInfo;
    const msg1 = cancelled1.payload.message as ChatMessageDto;
    expect(msg1.id).toBeTruthy();
    expect(msg1.content).toBe('');
    expect(msg1.toolCalls).toBeUndefined();
    expect(msg1.senderBotId).toBe(botA.id);
    expect(msg1.runTrace?.budgetStop).toEqual(stop1);
    expect(stop1.reason).toBe('spend_cap');

    let reloaded: ChatMessageDto[] = [];
    await orchestrator.deliverSessionMessages(group.id, user.id, (msgs) => {
      reloaded = msgs;
    });
    expect(reloaded).toHaveLength(2);
    expect(reloaded[1]).toMatchObject({
      id: msg1.id,
      role: 'assistant',
      content: '',
      senderBotId: botA.id,
      runTrace: { budgetStop: stop1 },
    });

    // 2) Loop circuit breaker stop -> RUN_LOOP_DETECTED and survives reload
    const second = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'Trigger loop breaker',
      mentionBotIds: [botA.id],
    });
    await waitFor(() =>
      frames.some((f) => f.event === 'chat.run.cancelled' && f.payload.runId === second.runId),
    );
    const runRecord2 = await repo.findChatRunById(second.runId!);
    expect(runRecord2?.status).toBe('cancelled');
    expect(runRecord2?.errorCode).toBe(RUN_LOOP_DETECTED_ERROR_CODE);
    const cancelled2 = frames.find(
      (f) => f.event === 'chat.run.cancelled' && f.payload.runId === second.runId,
    )!;
    const stop2 = cancelled2.payload.budgetStop as RunBudgetStopInfo;
    const msg2 = cancelled2.payload.message as ChatMessageDto;
    expect(stop2.reason).toBe('loop_consecutive_errors');
    expect(msg2.runTrace?.budgetStop).toEqual(stop2);

    let reloadedAfterLoop: ChatMessageDto[] = [];
    await orchestrator.deliverSessionMessages(group.id, user.id, (msgs) => {
      reloadedAfterLoop = msgs;
    });
    expect(reloadedAfterLoop).toHaveLength(4);
    expect(reloadedAfterLoop[3]).toMatchObject({
      id: msg2.id,
      runTrace: { budgetStop: stop2 },
    });
  });

  it('supports step-cap pause -> allow_once (Continue) and pause -> deny (Stop) across Group responders via ApprovalCoordinator', async () => {
    const { repo, user, botA, botB, botC, group } = await seedGroupFixture();
    await repo.updateBot(botB.id, user.id, { maxSteps: 2, maxSpendUsd: null });
    const { registry, frames } = createCapturingRegistry();
    const approvalCoordinator = new ApprovalCoordinator({ approvalTimeoutMs: 15_000 });
    disposables.push(() => approvalCoordinator.dispose());

    let callIndex = 0;
    let deniedToolExecuted = false;

    const runner = new ClaudeSdkInferenceRunner(
      {},
      makeFakeQuery(async function* (options: Options) {
        callIndex += 1;
        const sdkSessionId = `sdk-group-approval-${callIndex}`;

        if (callIndex === 1 || callIndex === 3) {
          for (let step = 1; step <= 2; step += 1) {
            const toolUseId = `tu-a-${callIndex}-${step}`;
            const pre = await callPreToolHook(options, {
              sessionId: sdkSessionId,
              toolName: 'shell',
              toolInput: { step },
              toolUseId,
            });
            expect(pre).toEqual({ continue: true });
            await callPostToolHook(options, { sessionId: sdkSessionId, toolName: 'shell', toolUseId });
          }
          for (const msg of textAndResult(sdkSessionId, `Alpha done (${callIndex}).`, 0.04, 3)) {
            yield msg;
          }
          return;
        }

        const toolUseId = `tu-b-${callIndex}`;
        const pre = await callPreToolHook(options, {
          sessionId: sdkSessionId,
          toolName: 'shell',
          toolInput: { cmd: 'beta-step-3' },
          toolUseId,
        });
        if ('continue' in pre && !pre.continue) return;
        if (callIndex === 4) deniedToolExecuted = true;
        await callPostToolHook(options, { sessionId: sdkSessionId, toolName: 'shell', toolUseId });
        for (const msg of textAndResult(sdkSessionId, 'Beta continued and finished.', 0.03, 2)) {
          yield msg;
        }
      }),
    );

    const orchestrator = createOrchestrator(repo, runner, registry, { approvalCoordinator });

    // 1) Pause -> allow_once (Continue) completes the Group relay cleanly
    const run1 = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'Approve group continuation',
      mentionBotIds: [botA.id, botB.id],
    });
    await waitFor(() => approvalCoordinator.listPendingByUser(user.id).length === 1);
    const pending1 = approvalCoordinator.listPendingByUser(user.id)[0]!;
    expect(pending1).toMatchObject({
      category: 'run_budget',
      machineId: `bot:${botB.id}`,
      machineLabel: 'Beta',
    });

    expect(
      approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId: group.id,
        runId: run1.runId!,
        approvalId: pending1.approvalId,
        decision: 'allow_for_session',
      }).resolved,
    ).toBe(false);
    expect(
      approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId: group.id,
        runId: run1.runId!,
        approvalId: pending1.approvalId,
        decision: 'allow_once',
      }).resolved,
    ).toBe(true);

    await waitFor(() =>
      frames.some((f) => f.event === 'chat.run.completed' && f.payload.runId === run1.runId),
    );
    const completedMsg1 = frames.find(
      (f) => f.event === 'chat.run.completed' && f.payload.runId === run1.runId,
    )!.payload.message as ChatMessageDto;
    expect(completedMsg1.senderBotId).toBe(botB.id);
    expect(completedMsg1.content).toBe('Beta continued and finished.');
    expect(completedMsg1.toolCalls?.some((tc) => tc.name === 'run_budget')).toBeFalsy();

    // 2) Pause -> deny (Stop) halts Beta immediately, never launches Gamma, persists stop message
    const run2 = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'Deny group continuation',
      mentionBotIds: [botA.id, botB.id, botC.id],
    });
    await waitFor(() => approvalCoordinator.listPendingByUser(user.id).length === 1);
    const pending2 = approvalCoordinator.listPendingByUser(user.id)[0]!;
    expect(pending2).toMatchObject({ category: 'run_budget', machineId: `bot:${botB.id}` });

    expect(
      approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId: group.id,
        runId: run2.runId!,
        approvalId: pending2.approvalId,
        decision: 'deny',
      }).resolved,
    ).toBe(true);

    await waitFor(() =>
      frames.some((f) => f.event === 'chat.run.cancelled' && f.payload.runId === run2.runId),
    );
    expect(deniedToolExecuted).toBe(false);
    expect(callIndex).toBe(4); // botC was NEVER launched

    const cancelled2 = frames.find(
      (f) => f.event === 'chat.run.cancelled' && f.payload.runId === run2.runId,
    )!;
    const stop2 = cancelled2.payload.budgetStop as RunBudgetStopInfo;
    const msg2 = cancelled2.payload.message as ChatMessageDto;
    expect(stop2).toMatchObject({ reason: 'step_cap', stepsUsed: 2, stepCap: 2 });
    expect(msg2.senderBotId).toBe(botB.id);
    expect(msg2.runTrace?.budgetStop).toEqual(stop2);
    expect(msg2.toolCalls?.some((tc) => tc.name === 'run_budget')).toBeFalsy();

    const runRecord2 = await repo.findChatRunById(run2.runId!);
    expect(runRecord2?.status).toBe('cancelled');
    expect(runRecord2?.errorCode).toBe(RUN_BUDGET_EXCEEDED_ERROR_CODE);

    let reloadedAfterDeny: ChatMessageDto[] = [];
    await orchestrator.deliverSessionMessages(group.id, user.id, (msgs) => {
      reloadedAfterDeny = msgs;
    });
    expect(reloadedAfterDeny.find((m) => m.id === msg2.id)).toMatchObject({
      senderBotId: botB.id,
      runTrace: { budgetStop: stop2 },
    });
  });

  it('isolates main-lane identical-call and consecutive-error loop streaks across distinct Group responders while preserving shared step and spend budgets', async () => {
    const { repo, user, botA, botB, group } = await seedGroupFixture();
    await repo.updateBot(botA.id, user.id, { maxSteps: 10, maxSpendUsd: 0.8 });
    await repo.updateBot(botB.id, user.id, { maxSteps: 5, maxSpendUsd: 0.5 });
    const { registry, frames } = createCapturingRegistry();
    const observedMaxBudgets: Array<number | undefined> = [];
    let callIndex = 0;

    const runner = new ClaudeSdkInferenceRunner(
      {},
      makeFakeQuery(async function* (options: Options) {
        callIndex += 1;
        observedMaxBudgets.push(options.maxBudgetUsd);
        const sdkSessionId = `sdk-group-loop-isolation-${callIndex}`;

        if (callIndex === 1) {
          // Responder A: 2 identical calls (below identical threshold 3) that both fail (hits error threshold 2, no 3rd call)
          for (let step = 1; step <= 2; step += 1) {
            const toolUseId = `tu-iso-a-${step}`;
            const pre = await callPreToolHook(options, {
              sessionId: sdkSessionId,
              toolName: 'shell',
              toolInput: { cmd: 'status' },
              toolUseId,
            });
            expect(pre).toEqual({ continue: true });
            await callPostToolHook(options, {
              sessionId: sdkSessionId,
              toolName: 'shell',
              toolUseId,
              isError: true,
            });
          }
          for (const msg of textAndResult(sdkSessionId, 'Alpha done after 2 errors.', 0.15, 3)) {
            yield msg;
          }
          return;
        }

        // Responder B: executes the exact same call twice (with 1 error) -> must NOT inherit A's identical-call or error streaks!
        for (let step = 1; step <= 2; step += 1) {
          const toolUseId = `tu-iso-b-${step}`;
          const pre = await callPreToolHook(options, {
            sessionId: sdkSessionId,
            toolName: 'shell',
            toolInput: { cmd: 'status' },
            toolUseId,
          });
          expect(pre).toEqual({ continue: true });
          await callPostToolHook(options, {
            sessionId: sdkSessionId,
            toolName: 'shell',
            toolUseId,
            isError: step === 1,
          });
        }
        // 5th total step across A (2) + B (3) hits shared maxSteps=5 cleanly on the 6th call
        const step5 = await callPreToolHook(options, {
          sessionId: sdkSessionId,
          toolName: 'shell',
          toolInput: { cmd: 'check-5' },
          toolUseId: 'tu-iso-b-3',
        });
        expect(step5).toEqual({ continue: true });
        await callPostToolHook(options, {
          sessionId: sdkSessionId,
          toolName: 'shell',
          toolUseId: 'tu-iso-b-3',
        });
        // 6th total step must trip shared step_cap (not loop_*)
        const step6 = await callPreToolHook(options, {
          sessionId: sdkSessionId,
          toolName: 'shell',
          toolInput: { cmd: 'check-6' },
          toolUseId: 'tu-iso-b-4',
        });
        if ('continue' in step6 && !step6.continue) return;
        for (const msg of textAndResult(sdkSessionId, 'Should not reach.', 0.1, 4)) {
          yield msg;
        }
      }),
    );

    const orchestrator = createOrchestrator(repo, runner, registry, {
      loopThresholds: {
        identicalCallThreshold: 3,
        consecutiveErrorThreshold: 2,
      },
    });

    const started = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: group.id,
      content: 'Check status across responders',
      mentionBotIds: [botA.id, botB.id],
    });
    await waitFor(() =>
      frames.some((f) => f.event === 'chat.run.cancelled' && f.payload.runId === started.runId),
    );

    expect(callIndex).toBe(2);
    // Shared spend ledger deducted A's $0.15 from locked $0.50 cap -> B receives $0.35
    expect(observedMaxBudgets).toEqual([0.5, 0.35]);
    const cancelled = frames.find(
      (f) => f.event === 'chat.run.cancelled' && f.payload.runId === started.runId,
    )!;
    const stop = cancelled.payload.budgetStop as RunBudgetStopInfo;
    expect(stop).toMatchObject({
      reason: 'step_cap',
      stepsUsed: 5,
      stepCap: 5,
    });
  });
});

import type {
  SDKMessage,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import {
  RUN_BUDGET_EXCEEDED_ERROR_CODE,
  RUN_LOOP_DETECTED_ERROR_CODE,
  type ChatMessageDto,
  type RunBudgetStopInfo,
  type WsEventFrame,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { ClaudeSdkInferenceRunner } from '../src/orchestrator/claude-sdk-runner.js';
import type { ApprovalAlertNotice } from '../src/orchestrator/run-turn.js';
import { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { BotsSessionStore } from '../src/transcript/session-store.js';
import type { WsConnectionRegistry } from '../src/ws/connection.js';
import type { MachineRegistry } from '../src/ws/machine-registry.js';
import { waitFor } from './support/async.js';
import {
  appendStore,
  callPostToolHook,
  callPreToolHook,
  createCapturingRegistry,
  makeFakeQuery,
  silentLogger,
  type CapturedEvent,
} from './support/run-budget-test-helpers.js';

function assertZeroOrphanedToolUses(entries: readonly SessionStoreEntry[]) {
  const toolUseIds = new Set<string>();
  const toolResultIds = new Set<string>();
  for (const entry of entries) {
    const message = entry.message as { content?: unknown } | undefined;
    if (!message || !Array.isArray(message.content)) continue;
    for (const block of message.content as Array<Record<string, unknown>>) {
      if (entry.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string') {
        toolUseIds.add(block.id);
      }
      if (entry.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        toolResultIds.add(block.tool_use_id);
      }
    }
  }
  const orphans = [...toolUseIds].filter((id) => !toolResultIds.has(id));
  expect(orphans).toEqual([]);
}

describe('Ticket #210: 1v1 step & loop pause -> Attention Inbox allow_once -> completes', () => {
  const disposables: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()!();
    }
  });

  it('pauses on step cap, notifies Attention Inbox / Desktop / Push, rejects allow_for_session, and completes after allow_once', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'slice2-step@example.com',
      passwordHash: 'hash',
      displayName: 'StepTester',
    });
    const sessionStore = new BotsSessionStore(repo);
    const { registry, frames } = createCapturingRegistry();
    const approvalCoordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 15_000,
    });
    disposables.push(() => approvalCoordinator.dispose());

    const desktopNotices: unknown[] = [];
    const machineRegistry = {
      broadcastToUser: (_uid: string, frame: unknown) => {
        desktopNotices.push(frame);
      },
    } as unknown as MachineRegistry;
    const pushNotices: ApprovalAlertNotice[] = [];

    let observedPreToolTimeoutSec: number | undefined;
    const sdkSessionId = 'sdk-slice2-step';

    const runner = new ClaudeSdkInferenceRunner(
      {},
      makeFakeQuery(async function* (options) {
        observedPreToolTimeoutSec = options.hooks?.PreToolUse?.[0]?.timeout;
        await appendStore(options, sdkSessionId, [
          {
            type: 'user',
            uuid: 'u-step-1',
            timestamp: '2026-12-26T08:10:00.000Z',
            message: { role: 'user', content: 'Run 3 steps' },
          },
        ]);

        for (let step = 1; step <= 3; step += 1) {
          const toolUseId = `tu-step-${step}`;
          const toolInput = { command: `echo ${step}` };
          const assistantEntry: SessionStoreEntry = {
            type: 'assistant',
            uuid: `a-step-${step}`,
            timestamp: `2026-12-26T08:10:0${step}.000Z`,
            message: {
              role: 'assistant',
              content: [
                { type: 'tool_use', id: toolUseId, name: 'shell', input: toolInput },
              ],
            },
          };
          await appendStore(options, sdkSessionId, [assistantEntry]);
          yield {
            type: 'assistant',
            session_id: sdkSessionId,
            message: assistantEntry.message,
          } as unknown as SDKMessage;

          const pre = await callPreToolHook(options, {
            sessionId: sdkSessionId,
            toolName: 'shell',
            toolInput,
            toolUseId,
          });
          expect(pre).toEqual({ continue: true });
          await callPostToolHook(options, {
            sessionId: sdkSessionId,
            toolName: 'shell',
            toolUseId,
          });

          const trEntry: SessionStoreEntry = {
            type: 'user',
            uuid: `u-tr-${step}`,
            timestamp: `2026-12-26T08:10:1${step}.000Z`,
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  content: `out-${step}`,
                  is_error: false,
                },
              ],
            },
          };
          await appendStore(options, sdkSessionId, [trEntry]);
          yield {
            type: 'user',
            session_id: sdkSessionId,
            message: trEntry.message,
          } as unknown as SDKMessage;
        }

        const finalEntry: SessionStoreEntry = {
          type: 'assistant',
          uuid: 'a-step-final',
          timestamp: '2026-12-26T08:10:20.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'All 3 steps finished.' }],
          },
        };
        await appendStore(options, sdkSessionId, [finalEntry]);
        yield {
          type: 'assistant',
          session_id: sdkSessionId,
          message: finalEntry.message,
        } as unknown as SDKMessage;
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 4,
          total_cost_usd: 0.02,
          session_id: sdkSessionId,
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
      approvalCoordinator,
      machineRegistry,
      onApprovalRequested: (notice) => pushNotices.push(notice),
      runBudgetDefaults: { interactiveMaxSteps: 2, interactiveMaxSpendUsd: null },
    });
    disposables.push(() => orchestrator.dispose());

    const started = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Run 3 steps',
    });
    expect(started.runId).toBeTruthy();

    await waitFor(() => approvalCoordinator.listPendingByUser(user.id).length === 1);
    const pending = approvalCoordinator.listPendingByUser(user.id)[0]!;
    expect(pending.category).toBe('run_budget');
    expect(pending.runId).toBe(started.runId);
    expect(observedPreToolTimeoutSec).toBe(Math.ceil(15_000 / 1000) + 30);

    expect(
      desktopNotices.some(
        (n) => (n as { type?: string; category?: string }).type === 'machine.approval.requested' &&
          (n as { category?: string }).category === 'run_budget',
      ),
    ).toBe(true);
    expect(pushNotices.some((n) => n.category === 'run_budget')).toBe(true);
    expect(
      frames.some(
        (f) => f.event === 'chat.tool.approval.requested' && f.payload.category === 'run_budget',
      ),
    ).toBe(true);
    expect(frames.some((f) => f.event === 'attention.updated')).toBe(true);

    const badResolve = approvalCoordinator.resolveApproval({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: started.runId!,
      approvalId: pending.approvalId,
      decision: 'allow_for_session',
    });
    expect(badResolve.resolved).toBe(false);

    const okResolve = approvalCoordinator.resolveApproval({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: started.runId!,
      approvalId: pending.approvalId,
      decision: 'allow_once',
    });
    expect(okResolve.resolved).toBe(true);

    await waitFor(() => frames.some((f) => f.event === 'chat.run.completed'));
    const completed = frames.find((f) => f.event === 'chat.run.completed')!;
    const msg = completed.payload.message as ChatMessageDto;
    expect(msg.content).toContain('All 3 steps finished.');
    expect(msg.toolCalls?.map((t) => t.id)).toEqual([
      'tu-step-1',
      'tu-step-2',
      'tu-step-3',
    ]);
    expect(msg.runTrace?.budgetStop).toBeUndefined();

    const runRecord = await repo.findChatRunById(started.runId!);
    expect(runRecord?.status).toBe('completed');
    expect(approvalCoordinator.listPendingByUser(user.id)).toHaveLength(0);
  });

  it('pauses on loop circuit breaker (identical calls) and completes after allow_once resets lane', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'slice2-loop@example.com',
      passwordHash: 'hash',
      displayName: 'LoopTester',
    });
    const sessionStore = new BotsSessionStore(repo);
    const { registry, frames } = createCapturingRegistry();
    const approvalCoordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 15_000,
    });
    disposables.push(() => approvalCoordinator.dispose());

    const sdkSessionId = 'sdk-slice2-loop';
    const runner = new ClaudeSdkInferenceRunner(
      {},
      makeFakeQuery(async function* (options) {
        for (let i = 1; i <= 3; i += 1) {
          const toolUseId = `tu-dup-${i}`;
          const pre = await callPreToolHook(options, {
            sessionId: sdkSessionId,
            toolName: 'read_file',
            toolInput: { path: 'same.txt' },
            toolUseId,
          });
          expect(pre).toEqual({ continue: true });
          await callPostToolHook(options, {
            sessionId: sdkSessionId,
            toolName: 'read_file',
            toolUseId,
          });
        }
        yield {
          type: 'assistant',
          session_id: sdkSessionId,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Loop resolved and finished.' }],
          },
        } as unknown as SDKMessage;
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 4,
          total_cost_usd: 0.01,
          session_id: sdkSessionId,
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
      approvalCoordinator,
      runBudgetDefaults: { interactiveMaxSteps: 10, interactiveMaxSpendUsd: null },
      loopThresholds: { identicalCallThreshold: 3, consecutiveErrorThreshold: 5 },
    });
    disposables.push(() => orchestrator.dispose());

    const started = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Read same file 3 times',
    });

    await waitFor(() => approvalCoordinator.listPendingByUser(user.id).length === 1);
    const pending = approvalCoordinator.listPendingByUser(user.id)[0]!;
    expect(pending.category).toBe('run_budget');

    approvalCoordinator.resolveApproval({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: started.runId!,
      approvalId: pending.approvalId,
      decision: 'allow_once',
    });

    await waitFor(() => frames.some((f) => f.event === 'chat.run.completed'));
    const completed = frames.find((f) => f.event === 'chat.run.completed')!;
    const msg = completed.payload.message as ChatMessageDto;
    expect(msg.content).toContain('Loop resolved and finished.');
    expect(msg.toolCalls).toBeUndefined();
  });
});

describe('Ticket #210: 1v1 pause -> deny & timeout -> chat.run.cancelled + State-before-Broadcast + zero orphans + reload', () => {
  const disposables: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()!();
    }
  });

  it('settles cleanly on deny: persists transcript/sidecar/run status BEFORE broadcast, leaves zero orphaned tool_use, and survives reload', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'slice3-deny@example.com',
      passwordHash: 'hash',
      displayName: 'DenyTester',
    });
    const sessionStore = new BotsSessionStore(repo);
    const approvalCoordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 15_000,
    });
    disposables.push(() => approvalCoordinator.dispose());

    let orchestrator!: SessionOrchestrator;
    let runStatusAtBroadcast: string | undefined;
    let runErrorCodeAtBroadcast: string | null | undefined;
    let leaseActiveAtBroadcast: boolean | undefined;
    const frames: CapturedEvent[] = [];
    const registry = {
      broadcastFrame: (_userId: string, frame: WsEventFrame) => {
        frames.push({
          event: frame.event,
          payload: frame.payload as Record<string, unknown>,
        });
        if (frame.event === 'chat.run.cancelled') {
          leaseActiveAtBroadcast = orchestrator.hasActiveLease(defaultBot.id);
          const payload = frame.payload as { runId: string };
          void repo.findChatRunById(payload.runId).then((rec) => {
            runStatusAtBroadcast = rec?.status;
            runErrorCodeAtBroadcast = rec?.errorCode;
          });
        }
      },
      broadcastToUser: (_userId: string, event: string, payload: unknown) => {
        frames.push({ event, payload: payload as Record<string, unknown> });
      },
    } as unknown as WsConnectionRegistry;

    const sdkSessionId = 'sdk-slice3-deny';
    const runner = new ClaudeSdkInferenceRunner(
      {},
      makeFakeQuery(async function* (options) {
        await appendStore(options, sdkSessionId, [
          {
            type: 'user',
            uuid: 'u-deny-1',
            timestamp: '2026-12-26T08:20:00.000Z',
            message: { role: 'user', content: 'Do two steps' },
          },
        ]);

        const a1: SessionStoreEntry = {
          type: 'assistant',
          uuid: 'a-deny-1',
          timestamp: '2026-12-26T08:20:01.000Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Working on step 1...' },
              { type: 'tool_use', id: 'tu-d-1', name: 'shell', input: { command: 'ls' } },
            ],
          },
        };
        await appendStore(options, sdkSessionId, [a1]);
        yield { type: 'assistant', session_id: sdkSessionId, message: a1.message } as unknown as SDKMessage;
        const pre1 = await callPreToolHook(options, {
          sessionId: sdkSessionId,
          toolName: 'shell',
          toolInput: { command: 'ls' },
          toolUseId: 'tu-d-1',
        });
        expect(pre1).toEqual({ continue: true });
        await callPostToolHook(options, { sessionId: sdkSessionId, toolName: 'shell', toolUseId: 'tu-d-1' });
        const tr1: SessionStoreEntry = {
          type: 'user',
          uuid: 'u-d-tr-1',
          timestamp: '2026-12-26T08:20:02.000Z',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu-d-1', content: 'files', is_error: false }],
          },
        };
        await appendStore(options, sdkSessionId, [tr1]);
        yield { type: 'user', session_id: sdkSessionId, message: tr1.message } as unknown as SDKMessage;

        const a2: SessionStoreEntry = {
          type: 'assistant',
          uuid: 'a-deny-2',
          timestamp: '2026-12-26T08:20:03.000Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tu-d-2', name: 'shell', input: { command: 'rm -rf' } },
            ],
          },
        };
        await appendStore(options, sdkSessionId, [a2]);
        yield { type: 'assistant', session_id: sdkSessionId, message: a2.message } as unknown as SDKMessage;
        const pre2 = await callPreToolHook(options, {
          sessionId: sdkSessionId,
          toolName: 'shell',
          toolInput: { command: 'rm -rf' },
          toolUseId: 'tu-d-2',
        });
        expect((pre2 as { continue?: boolean }).continue).toBe(false);
        expect(options.abortController?.signal.aborted).toBe(true);
      }),
    );

    orchestrator = new SessionOrchestrator({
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
      runBudgetDefaults: { interactiveMaxSteps: 1, interactiveMaxSpendUsd: null },
    });
    disposables.push(() => orchestrator.dispose());

    const started = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Do two steps',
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

    await waitFor(() => frames.some((f) => f.event === 'chat.run.cancelled'));
    await waitFor(() => runStatusAtBroadcast !== undefined);

    expect(leaseActiveAtBroadcast).toBe(false);
    expect(runStatusAtBroadcast).toBe('cancelled');
    expect(runErrorCodeAtBroadcast).toBe(RUN_BUDGET_EXCEEDED_ERROR_CODE);

    const cancelled = frames.find((f) => f.event === 'chat.run.cancelled')!;
    const topStop = cancelled.payload.budgetStop as RunBudgetStopInfo;
    const msg = cancelled.payload.message as ChatMessageDto;
    expect(topStop.reason).toBe('step_cap');
    expect(topStop.stepsUsed).toBe(1);
    expect(topStop.stepCap).toBe(1);
    expect(msg.runTrace?.budgetStop).toEqual(topStop);
    expect(msg.id).toBe('a-deny-1');

    const transcript = await sessionStore.loadMainTranscript(sdkSessionId);
    expect(transcript).not.toBeNull();
    assertZeroOrphanedToolUses(transcript!);

    let reloaded: ChatMessageDto[] = [];
    const found = await orchestrator.deliverSessionMessages(
      defaultBot.id,
      user.id,
      (msgs) => {
        reloaded = msgs;
      },
    );
    expect(found).toBe(true);
    expect(reloaded).toHaveLength(2);
    expect(reloaded[1]!.id).toBe('a-deny-1');
    expect(reloaded[1]!.content).toContain('Working on step 1...');
    expect(reloaded[1]!.toolCalls?.map((t) => t.id)).toEqual(['tu-d-1', 'tu-d-2']);
    expect(reloaded[1]!.toolCalls?.[1]!.status).toBe('cancelled');
    expect(reloaded[1]!.runTrace?.budgetStop).toEqual(topStop);
  });

  it('records RUN_LOOP_DETECTED on consecutive tool error loop deny and settles cleanly on approval timeout', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'slice3-loop-timeout@example.com',
      passwordHash: 'hash',
      displayName: 'LoopTimeout',
    });
    const sessionStore = new BotsSessionStore(repo);
    const { registry, frames } = createCapturingRegistry();
    const approvalCoordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 80,
    });
    disposables.push(() => approvalCoordinator.dispose());

    const sdkSessionId = 'sdk-slice3-loop';
    let turnNumber = 0;
    const runner = new ClaudeSdkInferenceRunner(
      {},
      makeFakeQuery(async function* (options) {
        turnNumber += 1;
        if (turnNumber === 1) {
          for (let i = 1; i <= 3; i += 1) {
            const tuId = `tu-err-${i}`;
            const pre = await callPreToolHook(options, {
              sessionId: sdkSessionId,
              toolName: 'shell',
              toolInput: { command: `fail-${i}` },
              toolUseId: tuId,
            });
            if ((pre as { continue?: boolean }).continue === false) return;
            await callPostToolHook(options, {
              sessionId: sdkSessionId,
              toolName: 'shell',
              toolUseId: tuId,
              isError: true,
            });
          }
        } else {
          const aEntry: SessionStoreEntry = {
            type: 'assistant',
            uuid: 'a-to-1',
            timestamp: '2026-12-26T08:25:01.000Z',
            message: {
              role: 'assistant',
              content: [
                { type: 'tool_use', id: 'tu-to-1', name: 'shell', input: { command: 'echo hi' } },
              ],
            },
          };
          await appendStore(options, sdkSessionId, [aEntry]);
          yield { type: 'assistant', session_id: sdkSessionId, message: aEntry.message } as unknown as SDKMessage;
          await callPreToolHook(options, {
            sessionId: sdkSessionId,
            toolName: 'shell',
            toolInput: { command: 'echo hi' },
            toolUseId: 'tu-to-1',
          });
          await callPostToolHook(options, { sessionId: sdkSessionId, toolName: 'shell', toolUseId: 'tu-to-1' });
          await appendStore(options, sdkSessionId, [
            {
              type: 'user',
              uuid: 'u-to-tr-1',
              timestamp: '2026-12-26T08:25:02.000Z',
              message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'tu-to-1', content: 'hi', is_error: false }],
              },
            },
          ]);

          const a2: SessionStoreEntry = {
            type: 'assistant',
            uuid: 'a-to-2',
            timestamp: '2026-12-26T08:25:03.000Z',
            message: {
              role: 'assistant',
              content: [
                { type: 'tool_use', id: 'tu-to-2', name: 'shell', input: { command: 'echo 2' } },
              ],
            },
          };
          await appendStore(options, sdkSessionId, [a2]);
          yield { type: 'assistant', session_id: sdkSessionId, message: a2.message } as unknown as SDKMessage;
          await callPreToolHook(options, {
            sessionId: sdkSessionId,
            toolName: 'shell',
            toolInput: { command: 'echo 2' },
            toolUseId: 'tu-to-2',
          });
        }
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
      approvalCoordinator,
      runBudgetDefaults: { interactiveMaxSteps: 5, interactiveMaxSpendUsd: null },
      loopThresholds: { identicalCallThreshold: 3, consecutiveErrorThreshold: 2 },
    });
    disposables.push(() => orchestrator.dispose());

    const run1 = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Trigger error loop',
    });
    await waitFor(() => approvalCoordinator.listPendingByUser(user.id).length === 1);
    const p1 = approvalCoordinator.listPendingByUser(user.id)[0]!;
    approvalCoordinator.resolveApproval({
      userId: user.id,
      sessionId: defaultBot.id,
      runId: run1.runId!,
      approvalId: p1.approvalId,
      decision: 'deny',
    });

    await waitFor(() => frames.filter((f) => f.event === 'chat.run.cancelled').length === 1);
    const rec1 = await repo.findChatRunById(run1.runId!);
    expect(rec1?.status).toBe('cancelled');
    expect(rec1?.errorCode).toBe(RUN_LOOP_DETECTED_ERROR_CODE);
    const c1 = frames.find((f) => f.event === 'chat.run.cancelled')!;
    expect((c1.payload.budgetStop as RunBudgetStopInfo).reason).toBe('loop_consecutive_errors');

    await repo.updateBot(defaultBot.id, user.id, { maxSteps: 1 });
    const run2 = await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Trigger step timeout',
    });

    await waitFor(() => frames.filter((f) => f.event === 'chat.run.cancelled').length === 2);
    const rec2 = await repo.findChatRunById(run2.runId!);
    expect(rec2?.status).toBe('cancelled');
    expect(rec2?.errorCode).toBe(RUN_BUDGET_EXCEEDED_ERROR_CODE);

    const cancelledEvents = frames.filter((f) => f.event === 'chat.run.cancelled');
    const c2 = cancelledEvents[1]!;
    const stop2 = c2.payload.budgetStop as RunBudgetStopInfo;
    expect(stop2.reason).toBe('step_cap');
    expect((c2.payload.message as ChatMessageDto).runTrace?.budgetStop).toEqual(stop2);

    const botRecord = await repo.findBotRecordByIdForUser(defaultBot.id, user.id);
    const transcript = await sessionStore.loadMainTranscript(botRecord!.sdkSessionId!);
    expect(transcript).not.toBeNull();
    assertZeroOrphanedToolUses(transcript!);

    let reloaded: ChatMessageDto[] = [];
    await orchestrator.deliverSessionMessages(defaultBot.id, user.id, (msgs) => {
      reloaded = msgs;
    });
    const lastAssistant = reloaded[reloaded.length - 1]!;
    expect(lastAssistant.role).toBe('assistant');
    expect(lastAssistant.runTrace?.budgetStop).toEqual(stop2);
  });
});

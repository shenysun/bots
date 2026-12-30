import type { BotDto, GroupDto } from '@bots/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { HandoffRegistry } from '../src/execution/handoff-registry.js';
import { createHandoffTeardownWiring } from '../src/execution/handoff-teardown.js';
import { TurnMemorySuppressionGuard } from '../src/execution/turn-memory-guard.js';
import { TurnTaintTracker } from '../src/execution/turn-taint.js';
import type { ExecutionTarget } from '../src/execution/types.js';
import {
  createInitialGroupRun,
  executeGroupRelayRun,
  type GroupRelayHost,
} from '../src/orchestrator/group-relay.js';
import { RunEventLog } from '../src/orchestrator/run-buffer.js';
import { EMPTY_RUN_PROJECTION, type OpenedRun } from '../src/orchestrator/run-state.js';
import { buildHumanHandoffGate } from '../src/orchestrator/run-turn-approvals.js';
import { streamRunTurn, type RunTurnDeps } from '../src/orchestrator/run-turn.js';
import type { InferenceStreamEvent } from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

function makeBot(id: string, name: string): BotDto {
  const now = new Date().toISOString();
  return {
    id,
    userId: 'user-1',
    name,
    description: `${name} bot`,
    avatar: 'sparkles',
    systemPrompt: `You are ${name}.`,
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: id === 'bot-1',
    createdAt: now,
    updatedAt: now,
  };
}

function makeTestEnv() {
  return parseServerEnv({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    SESSION_SECRET: 'test-session-secret-must-be-long-enough',
    ENABLE_DEV_LOGIN: 'true',
  });
}

describe('spec-127 handoff lifecycle review fixes', () => {
  let serverCtx: BotsServerContext | null = null;

  afterEach(async () => {
    if (serverCtx) {
      await serverCtx.app.close();
      serverCtx = null;
    }
  });

  it('preserves auto-handoff suppressions across multi-bot group relay steps (i > 0) and clears them on a fresh user turn', async () => {
    const handoffRegistry = new HandoffRegistry();
    const repository = new InMemoryBotsRepository();
    const botA = makeBot('bot-a', 'Alpha');
    const botB = makeBot('bot-b', 'Beta');
    const group: GroupDto = {
      id: 'group-1',
      userId: 'user-1',
      name: 'Research Team',
      description: '',
      memberBotIds: [botA.id, botB.id],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    // Seed a stale suppression from an earlier turn; responder 0 MUST clear it on fresh user turn.
    handoffRegistry.suppressAutoHandoff({
      userId: 'user-1',
      threadId: group.id,
      tabId: 'tab-1',
      origin: 'https://stale.example.com',
      reason: 'denied',
      provider: 'cloudflare',
    });

    let suppressOnBotA = true;
    const observedDuringStep: Array<{
      botId: string;
      stalePresent: boolean;
      step0Present: boolean;
    }> = [];
    const runDeps = {
      handoffRegistry,
      model: 'claude-sonnet-4-6',
      repository: {
        listSkillsByIds: async () => [],
        listConnectorsByUserId: async () => [],
        listDesktopHostsByUserId: async () => [],
      },
      leases: {
        acquire: async () => ({
          sdkSessionId: null,
          claudeConfigDir: '/tmp/claude',
        }),
        bindSession: () => {},
        dropByBotId: async () => {},
        drop: async () => {},
      },
      sessionStore: { loadMainTranscript: async () => null },
      registry: { broadcastToUser: vi.fn(() => 1) },
      runner: {
        async *runTurn(input: { bot: BotDto }) {
          if (input.bot.id === botA.id) {
            observedDuringStep.push({
              botId: input.bot.id,
              stalePresent: Boolean(
                handoffRegistry.getAutoHandoffSuppression(
                  'user-1',
                  group.id,
                  'tab-1',
                  'https://stale.example.com',
                ),
              ),
              step0Present: Boolean(
                handoffRegistry.getAutoHandoffSuppression(
                  'user-1',
                  group.id,
                  'tab-1',
                  'https://wall.example.com',
                ),
              ),
            });
            if (suppressOnBotA) {
              handoffRegistry.suppressAutoHandoff({
                userId: 'user-1',
                threadId: group.id,
                tabId: 'tab-1',
                origin: 'https://wall.example.com',
                reason: 'denied',
                provider: 'cloudflare',
              });
            }
          } else {
            observedDuringStep.push({
              botId: input.bot.id,
              stalePresent: Boolean(
                handoffRegistry.getAutoHandoffSuppression(
                  'user-1',
                  group.id,
                  'tab-1',
                  'https://stale.example.com',
                ),
              ),
              step0Present: Boolean(
                handoffRegistry.getAutoHandoffSuppression(
                  'user-1',
                  group.id,
                  'tab-1',
                  'https://wall.example.com',
                ),
              ),
            });
          }
          yield {
            type: 'completed' as const,
            message: {
              id: `msg-${input.bot.id}`,
              role: 'assistant' as const,
              content: `reply from ${input.bot.name}`,
              createdAt: new Date().toISOString(),
            },
          };
        },
      },
    } as unknown as RunTurnDeps;

    const runLog = new RunEventLog(100);
    const host: GroupRelayHost = {
      repository,
      sessionStore: { settle: async () => {} } as unknown as GroupRelayHost['sessionStore'],
      registry: { broadcastToUser: vi.fn(() => 1) } as unknown as GroupRelayHost['registry'],
      logger: { error: vi.fn(), warn: vi.fn() } as unknown as GroupRelayHost['logger'],
      leases: {
        drop: async () => {},
        dropByBotId: async () => {},
        release: () => {},
      } as unknown as GroupRelayHost['leases'],
      runLog,
      runDeps,
      track: () => {},
      publish: () => {},
      publishRunEvent: (run) => run,
      publishOutcome: () => {},
      finish: async () => {},
    };

    const initialRun = createInitialGroupRun({
      runId: 'run-relay-1',
      sessionId: group.id,
      userId: 'user-1',
      group,
      members: [botA, botB],
      firstBot: botA,
      history: [],
      userContent: 'Check the site together',
      buffer: runLog.begin(group.id, 'run-relay-1'),
    });

    await executeGroupRelayRun({
      group,
      members: [botA, botB],
      responders: [botA, botB],
      initialHistory: [],
      initialRun,
      runDeps,
      host,
    });

    expect(observedDuringStep).toEqual([
      { botId: botA.id, stalePresent: false, step0Present: false },
      { botId: botB.id, stalePresent: false, step0Present: true },
    ]);
    expect(
      handoffRegistry.getAutoHandoffSuppression(
        'user-1',
        group.id,
        'tab-1',
        'https://wall.example.com',
      ),
    ).toMatchObject({ reason: 'denied', provider: 'cloudflare' });

    // Next fresh user turn clears the previous turn's suppression
    suppressOnBotA = false;
    const nextRun = createInitialGroupRun({
      runId: 'run-relay-2',
      sessionId: group.id,
      userId: 'user-1',
      group,
      members: [botA, botB],
      firstBot: botA,
      history: [],
      userContent: 'Try again now',
      buffer: runLog.begin(group.id, 'run-relay-2'),
    });
    const nextResult = await streamRunTurn(nextRun, runDeps, {
      onOpen: () => {},
      onEvent: (r) => r,
    });
    expect(nextResult.kind).toBe('completed');
    expect(
      handoffRegistry.getAutoHandoffSuppression(
        'user-1',
        group.id,
        'tab-1',
        'https://wall.example.com',
      ),
    ).toBeUndefined();

    handoffRegistry.dispose();
  });

  it('clears HandoffRegistry suppressions on auth logout and settles/clears on session releaseLease in production wiring', async () => {
    const repository = new InMemoryBotsRepository();
    serverCtx = await buildServer({ env: makeTestEnv(), repository });

    const regA = await serverCtx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'alice-handoff@example.com',
        password: 'password123',
        displayName: 'Alice',
      },
    });
    const { user: alice, sessionToken: aliceToken } = regA.json() as {
      user: { id: string };
      sessionToken: string;
    };
    const regB = await serverCtx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'bob-handoff@example.com',
        password: 'password123',
        displayName: 'Bob',
      },
    });
    const { user: bob } = regB.json() as { user: { id: string } };

    // 1. Thread/Group invalidation via orchestrator.releaseLease(sessionId, userId) settles handoffs + clears suppressions
    serverCtx.handoffRegistry.register({
      userId: alice.id,
      threadId: 'group-del',
      runId: 'run-del',
      botId: 'bot-1',
      approvalId: 'appr-del',
      liveSessionId: 'live-del',
      tabId: 'tab-1',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    serverCtx.handoffRegistry.suppressAutoHandoff({
      userId: alice.id,
      threadId: 'group-del',
      tabId: 'tab-1',
      origin: 'https://deleted.example.com',
      reason: 'denied',
      provider: 'cloudflare',
    });
    serverCtx.handoffRegistry.suppressAutoHandoff({
      userId: alice.id,
      threadId: 'thread-keep',
      tabId: 'tab-1',
      origin: 'https://keep.example.com',
      reason: 'timed_out',
      provider: 'aws_waf',
    });

    await serverCtx.orchestrator.releaseLease('group-del', alice.id);
    expect(serverCtx.handoffRegistry.getByApprovalId('appr-del')).toBeUndefined();
    expect(
      serverCtx.handoffRegistry.getAutoHandoffSuppression(
        alice.id,
        'group-del',
        'tab-1',
        'https://deleted.example.com',
      ),
    ).toBeUndefined();
    expect(
      serverCtx.handoffRegistry.getAutoHandoffSuppression(
        alice.id,
        'thread-keep',
        'tab-1',
        'https://keep.example.com',
      ),
    ).toBeDefined();

    // 2. Auth logout clears Alice's remaining suppressions without touching Bob's
    serverCtx.handoffRegistry.suppressAutoHandoff({
      userId: bob.id,
      threadId: 'bob-thread',
      tabId: 'tab-1',
      origin: 'https://bob.example.com',
      reason: 'still_blocked',
      provider: 'datadome',
    });

    const logoutRes = await serverCtx.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(
      serverCtx.handoffRegistry.getAutoHandoffSuppression(
        alice.id,
        'thread-keep',
        'tab-1',
        'https://keep.example.com',
      ),
    ).toBeUndefined();
    expect(
      serverCtx.handoffRegistry.getAutoHandoffSuppression(
        bob.id,
        'bob-thread',
        'tab-1',
        'https://bob.example.com',
      ),
    ).toMatchObject({ reason: 'still_blocked', provider: 'datadome' });
  });

  it('keeps underlying closePromise in inFlight after first caller times out so a second caller joins the same teardown', async () => {
    const handoffRegistry = new HandoffRegistry();
    let releaseFirstClose!: () => void;
    let callCount = 0;
    const closeByApprovalId = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<void>((resolve) => {
          releaseFirstClose = resolve;
        });
      }
      return Promise.resolve();
    });

    const wiring = createHandoffTeardownWiring(
      handoffRegistry,
      { closeByApprovalId },
      { timeoutMs: 25 },
    );

    // Caller 1 hits the 25ms timeout while closeByApprovalId is still pending
    await wiring.awaitTeardown('appr-slow', 'Handoff completed');
    expect(closeByApprovalId).toHaveBeenCalledTimes(1);

    // Caller 2 joins the SAME underlying in-flight closePromise (must NOT invoke closeByApprovalId a second time)
    let secondDone = false;
    const secondWait = wiring
      .awaitTeardown('appr-slow', 'Handoff completed')
      .then(() => {
        secondDone = true;
      });
    await Promise.resolve();
    expect(closeByApprovalId).toHaveBeenCalledTimes(1);
    expect(secondDone).toBe(false);

    // Settling the underlying closePromise completes Caller 2 and cleans up inFlight
    releaseFirstClose();
    await secondWait;
    expect(secondDone).toBe(true);

    // After cleanup, a new call starts fresh
    await wiring.awaitTeardown('appr-slow', 'Handoff completed');
    expect(closeByApprovalId).toHaveBeenCalledTimes(2);

    wiring.unsubscribe();
    handoffRegistry.dispose();
  });

  it('uses explicit autoTriggered discriminant on HumanHandoffRequest rather than inferring from sourceTool/origin', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const handoffRegistry = new HandoffRegistry();
    const emitted: InferenceStreamEvent[] = [];
    const sink = {
      getToolCalls: () => [],
      emit: (ev: InferenceStreamEvent) => emitted.push(ev),
    };
    const now = new Date().toISOString();
    const run: OpenedRun = {
      userId: 'user-1',
      sessionId: 'thread-1',
      runId: 'run-1',
      botId: 'bot-1',
      bot: makeBot('bot-1', 'Prime'),
      prompt: 'hi',
      systemPrompt: '',
      userMessage: { id: 'm1', role: 'user', content: 'hi', createdAt: now },
      controller: new AbortController(),
      taintTracker: new TurnTaintTracker(),
      memorySuppressionGuard: new TurnMemorySuppressionGuard(),
      buffer: {} as OpenedRun['buffer'],
      projection: EMPTY_RUN_PROJECTION,
      sdkSessionId: 'sdk-1',
      claudeConfigDir: '/tmp/claude',
      baselineEntryCount: 0,
      resolvedExecutionTarget: {
        kind: 'cloud_sandbox',
        targetKey: 'cloud_sandbox',
        available: true,
        target: {} as ExecutionTarget,
        promptContext: { kind: 'cloud_sandbox', botId: 'bot-1' },
      },
    };
    const deps = {
      approvalCoordinator: coordinator,
      handoffRegistry,
      registry: { broadcastToUser: vi.fn(() => 1) },
    } as unknown as RunTurnDeps;
    const gate = buildHumanHandoffGate(run, deps, sink)!;

    // Without autoTriggered: true, even with sourceTool/origin populated, manual args shape is preserved
    const manualPromise = gate({
      sourceTool: 'browser_navigate',
      origin: 'https://app.example.com',
      reason: 'Sign in needed',
      prompt: 'Please log in',
      tabId: 'tab-1',
      url: 'https://app.example.com/login?next=/home',
      title: 'Sign In',
    });
    const manualReq = emitted[0] as Extract<
      InferenceStreamEvent,
      { type: 'tool_approval_requested' }
    >;
    expect(manualReq.input).toEqual({
      reason: 'Sign in needed',
      prompt: 'Please log in',
      url: 'https://app.example.com/login?next=/home',
      title: 'Sign In',
    });
    coordinator.resolveApproval({
      userId: 'user-1',
      sessionId: 'thread-1',
      runId: 'run-1',
      approvalId: manualReq.approvalId,
      decision: 'allow_once',
    });
    await manualPromise;

    // With autoTriggered: true, origin-only sanitization applies and untrusted title is omitted
    const autoPromise = gate({
      autoTriggered: true,
      reason: 'Cloudflare verification required on https://app.example.com/wall?secret=1',
      prompt: 'Complete verification on https://app.example.com/wall?secret=1',
      tabId: 'tab-1',
      url: 'https://app.example.com/wall?secret=1',
      title: 'UNTRUSTED_TITLE',
    });
    const autoReq = emitted[2] as Extract<
      InferenceStreamEvent,
      { type: 'tool_approval_requested' }
    >;
    expect(autoReq.input).toEqual({
      reason: 'Cloudflare verification required on https://app.example.com',
      prompt: 'Complete verification on https://app.example.com',
      url: 'https://app.example.com',
    });
    coordinator.resolveApproval({
      userId: 'user-1',
      sessionId: 'thread-1',
      runId: 'run-1',
      approvalId: autoReq.approvalId,
      decision: 'allow_once',
    });
    await autoPromise;

    coordinator.dispose();
    handoffRegistry.dispose();
  });
});

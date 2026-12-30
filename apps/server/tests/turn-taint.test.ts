import type { BotDto } from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import { TurnMemorySuppressionGuard } from '../src/execution/turn-memory-guard.js';
import { TurnTaintTracker } from '../src/execution/turn-taint.js';
import { RunBuffer } from '../src/orchestrator/run-buffer.js';
import {
  applyRunEvent,
  createActiveRun,
  EMPTY_RUN_PROJECTION,
  toRunEnvelope,
} from '../src/orchestrator/run-state.js';

const FAKE_BOT: BotDto = {
  id: 'bot-1',
  userId: 'user-1',
  name: 'Prime',
  description: 'Default bot',
  avatar: 'sparkles',
  isDefault: true,
  systemPrompt: 'Help.',
  memoryNotes: '',
  webSearchEnabled: true,
  executionEnabled: true,
  targetPreference: 'auto',
  modelTier: null,
  connectorIds: [],
  skillIds: [],
  secretIds: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('TurnTaintTracker', () => {
  it('starts untainted by default and transitions cleanly on markTainted', () => {
    const tracker = new TurnTaintTracker();
    expect(tracker.isTainted()).toBe(false);
    expect(tracker.getSource()).toBeUndefined();

    tracker.markTainted('web');
    expect(tracker.isTainted()).toBe(true);
    expect(tracker.getSource()).toBe('web');
  });

  it('preserves the first recorded TaintSource across subsequent markTainted calls', () => {
    const tracker = new TurnTaintTracker();
    tracker.markTainted('browser');
    tracker.markTainted('web');
    tracker.markTainted('external_mcp');
    tracker.markTainted('browser');

    expect(tracker.isTainted()).toBe(true);
    expect(tracker.getSource()).toBe('browser');
  });

  it('supports seeding an initialSource at construction and remains immutable after seeding', () => {
    const tracker = new TurnTaintTracker('webhook');
    expect(tracker.isTainted()).toBe(true);
    expect(tracker.getSource()).toBe('webhook');

    tracker.markTainted('external_mcp');
    expect(tracker.isTainted()).toBe(true);
    expect(tracker.getSource()).toBe('webhook');
  });
});

describe('run-state taint handle and approval event propagation', () => {
  const baseSeed = {
    runId: 'run-1',
    sessionId: 'sess-1',
    userId: 'user-1',
    botId: 'bot-1',
    bot: FAKE_BOT,
    systemPrompt: 'Help.',
    prompt: 'Hello',
    sdkSessionId: null,
  };

  it('initializes taintTracker cleanly by default and seeds webhook or initialTaintSource', () => {
    const clean = createActiveRun(baseSeed, new RunBuffer(16));
    expect(clean.taintTracker.isTainted()).toBe(false);
    expect(clean.taintTracker.getSource()).toBeUndefined();

    const webhook = createActiveRun(
      {
        ...baseSeed,
        routineMeta: {
          routineId: 'rt-1',
          routineName: 'Hook',
          triggerKind: 'webhook',
        },
      },
      new RunBuffer(16),
    );
    expect(webhook.taintTracker.getSource()).toBe('webhook');

    const scheduleClean = createActiveRun(
      {
        ...baseSeed,
        routineMeta: {
          routineId: 'rt-2',
          routineName: 'Cron',
          triggerKind: 'schedule',
        },
      },
      new RunBuffer(16),
    );
    expect(scheduleClean.taintTracker.isTainted()).toBe(false);

    const seeded = createActiveRun(
      {
        ...baseSeed,
        initialTaintSource: 'browser',
        initialMemoryExtractionSuppressed: true,
      },
      new RunBuffer(16),
    );
    expect(seeded.taintTracker.getSource()).toBe('browser');
    expect(clean.memorySuppressionGuard.isSuppressed()).toBe(false);
    expect(seeded.memorySuppressionGuard.isSuppressed()).toBe(true);
  });

  it('latches TurnMemorySuppressionGuard monotonically across shared references', () => {
    const guard = new TurnMemorySuppressionGuard();
    expect(guard.isSuppressed()).toBe(false);
    guard.suppress();
    expect(guard.isSuppressed()).toBe(true);
    guard.suppress();
    expect(guard.isSuppressed()).toBe(true);

    const preSuppressed = new TurnMemorySuppressionGuard(true);
    expect(preSuppressed.isSuppressed()).toBe(true);
  });

  it('propagates optional taintSource through applyRunEvent and toRunEnvelope', () => {
    const taintedEvent = {
      type: 'tool_approval_requested' as const,
      toolCallId: 'tc-1',
      approvalId: 'appr-1',
      category: 'shell' as const,
      machineId: 'm-1',
      machineLabel: 'MacBook',
      toolName: 'shell',
      summary: 'rm -rf /tmp/x',
      expiresAt: '2026-01-01T00:05:00.000Z',
      taintSource: 'browser' as const,
    };

    const next = applyRunEvent(EMPTY_RUN_PROJECTION, taintedEvent);
    expect(next.toolCalls[0]?.approval?.taintSource).toBe('browser');

    const envelope = toRunEnvelope(taintedEvent, {
      sessionId: 'sess-1',
      runId: 'run-1',
    });
    expect(envelope).toEqual({
      event: 'chat.tool.approval.requested',
      payload: {
        sessionId: 'sess-1',
        runId: 'run-1',
        toolCallId: 'tc-1',
        approvalId: 'appr-1',
        category: 'shell',
        machineId: 'm-1',
        machineLabel: 'MacBook',
        toolName: 'shell',
        summary: 'rm -rf /tmp/x',
        expiresAt: '2026-01-01T00:05:00.000Z',
        taintSource: 'browser',
      },
    });

    const cleanEnvelope = toRunEnvelope(
      {
        type: 'tool_approval_requested',
        toolCallId: 'tc-2',
        approvalId: 'appr-2',
        category: 'shell',
        machineId: 'm-1',
        machineLabel: 'MacBook',
        toolName: 'shell',
        summary: 'ls',
        expiresAt: '2026-01-01T00:05:00.000Z',
      },
      { sessionId: 'sess-1', runId: 'run-1' },
    );
    expect(cleanEnvelope?.payload).not.toHaveProperty('taintSource');
  });
});

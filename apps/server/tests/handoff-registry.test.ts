import { describe, expect, it, vi } from 'vitest';
import type { HandoffRegistryEntry } from '@bots/protocol';
import {
  HandoffRegistry,
  type HandoffSettledEvent,
} from '../src/execution/handoff-registry.js';

function makeEntry(
  overrides: Partial<HandoffRegistryEntry> = {},
): HandoffRegistryEntry {
  return {
    userId: 'user-1',
    threadId: 'thread-1',
    runId: 'run-1',
    botId: 'bot-1',
    approvalId: 'approval-1',
    liveSessionId: 'live-1',
    tabId: 'tab-1',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    ...overrides,
  };
}

describe('HandoffRegistry', () => {
  it('registers entries, looks up by approvalId and liveSessionId, and enforces single settlement', () => {
    const registry = new HandoffRegistry();
    const settledEvents: HandoffSettledEvent[] = [];
    const unsub = registry.onSettled((ev) => settledEvents.push(ev));

    const entry = makeEntry();
    registry.register(entry);

    expect(registry.size).toBe(1);
    expect(registry.getByApprovalId('approval-1')).toEqual(entry);
    expect(registry.getByLiveSessionId('live-1')).toEqual(entry);
    expect(registry.getActiveForThread('user-1', 'thread-1')).toEqual([entry]);
    expect(registry.getActiveForThread('user-2', 'thread-1')).toEqual([]);

    const first = registry.settle('approval-1', 'allow_once');
    expect(first).toEqual(entry);
    expect(registry.size).toBe(0);
    expect(registry.getByApprovalId('approval-1')).toBeUndefined();
    expect(registry.getByLiveSessionId('live-1')).toBeUndefined();

    // Second settlement is a no-op and does not notify listeners again
    const second = registry.settle('approval-1', 'deny');
    expect(second).toBeUndefined();
    expect(settledEvents).toEqual([{ entry, outcome: 'allow_once' }]);

    // Unsubscribe stops further notifications
    unsub();
    registry.register(makeEntry({ approvalId: 'approval-2', liveSessionId: 'live-2' }));
    registry.settle('approval-2', 'timed_out');
    expect(settledEvents).toHaveLength(1);
  });

  it('settles matching entries on settleByRun and settleBySession with cancelled default', () => {
    const registry = new HandoffRegistry();
    const outcomes: Array<{ approvalId: string; outcome: string }> = [];
    registry.onSettled((ev) =>
      outcomes.push({ approvalId: ev.entry.approvalId, outcome: ev.outcome }),
    );

    registry.register(makeEntry({ approvalId: 'a-1', liveSessionId: 'l-1', runId: 'run-1', threadId: 't-1' }));
    registry.register(makeEntry({ approvalId: 'a-2', liveSessionId: 'l-2', runId: 'run-2', threadId: 't-1' }));
    registry.register(makeEntry({ approvalId: 'a-3', liveSessionId: 'l-3', runId: 'run-3', threadId: 't-2' }));

    const runSettled = registry.settleByRun('user-1', 't-1', 'run-1');
    expect(runSettled.map((e) => e.approvalId)).toEqual(['a-1']);
    expect(registry.size).toBe(2);

    const sessionSettled = registry.settleBySession('user-1', 't-1', 'cancelled');
    expect(sessionSettled.map((e) => e.approvalId)).toEqual(['a-2']);
    expect(registry.size).toBe(1);

    registry.dispose();
    expect(registry.size).toBe(0);
    expect(outcomes).toEqual([
      { approvalId: 'a-1', outcome: 'cancelled' },
      { approvalId: 'a-2', outcome: 'cancelled' },
      { approvalId: 'a-3', outcome: 'cancelled' },
    ]);
  });

  it('isolates listener errors so other listeners and cleanup still run', () => {
    const registry = new HandoffRegistry();
    const goodListener = vi.fn();
    registry.onSettled(() => {
      throw new Error('listener boom');
    });
    registry.onSettled(goodListener);

    const entry = makeEntry();
    registry.register(entry);
    expect(registry.settle('approval-1', 'deny')).toEqual(entry);
    expect(registry.size).toBe(0);
    expect(goodListener).toHaveBeenCalledWith({ entry, outcome: 'deny' });
  });
});

import { describe, expect, it } from 'vitest';
import { TurnTaintTracker } from '../src/execution/turn-taint.js';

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

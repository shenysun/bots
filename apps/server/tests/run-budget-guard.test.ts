import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOOP_CONSECUTIVE_ERROR_THRESHOLD,
  DEFAULT_LOOP_IDENTICAL_CALL_THRESHOLD,
  DEFAULT_RUN_BUDGET_DEFAULTS,
  RunBudgetGuard,
  hashToolInput,
  resolveEffectiveGroupRunBudget,
  resolveEffectiveRunBudget,
  type RunBudgetApprovalRequest,
} from '../src/orchestrator/run-budget-guard.js';

describe('resolveEffectiveRunBudget', () => {
  it('applies routine.cap ?? bot.cap ?? serverDefault(isRoutine) precedence', () => {
    // Interactive default when both bot and routine inherit
    expect(resolveEffectiveRunBudget({ isRoutine: false })).toEqual({
      maxSteps: DEFAULT_RUN_BUDGET_DEFAULTS.interactiveMaxSteps,
      maxSpendUsd: DEFAULT_RUN_BUDGET_DEFAULTS.interactiveMaxSpendUsd,
    });

    // Routine default when both bot and routine inherit
    expect(resolveEffectiveRunBudget({ isRoutine: true })).toEqual({
      maxSteps: DEFAULT_RUN_BUDGET_DEFAULTS.routineMaxSteps,
      maxSpendUsd: DEFAULT_RUN_BUDGET_DEFAULTS.routineMaxSpendUsd,
    });

    // Bot override beats server default; null falls through
    expect(
      resolveEffectiveRunBudget({
        isRoutine: false,
        bot: { maxSteps: 35, maxSpendUsd: null },
      }),
    ).toEqual({
      maxSteps: 35,
      maxSpendUsd: null,
    });

    expect(
      resolveEffectiveRunBudget({
        isRoutine: true,
        bot: { maxSteps: null, maxSpendUsd: 2.5 },
        routine: { maxSteps: 12, maxSpendUsd: null },
      }),
    ).toEqual({
      maxSteps: 12,
      maxSpendUsd: 2.5,
    });

    // Routine override beats bot override
    expect(
      resolveEffectiveRunBudget({
        isRoutine: true,
        bot: { maxSteps: 80, maxSpendUsd: 5 },
        routine: { maxSteps: 10, maxSpendUsd: 0.5 },
      }),
    ).toEqual({
      maxSteps: 10,
      maxSpendUsd: 0.5,
    });
  });

  it('property: precedence always matches routine ?? bot ?? serverDefault(isRoutine)', async () => {
    const capStepsArb = fc.option(fc.integer({ min: 1, max: 200 }), {
      nil: null,
    });
    const capSpendArb = fc.option(
      fc.integer({ min: 1, max: 100_000 }).map((cents) => cents / 100),
      { nil: null },
    );

    await fc.assert(
      fc.property(
        fc.boolean(),
        capStepsArb,
        capSpendArb,
        capStepsArb,
        capSpendArb,
        fc.integer({ min: 1, max: 200 }),
        capSpendArb,
        fc.integer({ min: 1, max: 200 }),
        capSpendArb,
        (
          isRoutine,
          botSteps,
          botSpend,
          routineSteps,
          routineSpend,
          interactiveMaxSteps,
          interactiveMaxSpendUsd,
          routineMaxSteps,
          routineMaxSpendUsd,
        ) => {
          const resolved = resolveEffectiveRunBudget({
            isRoutine,
            bot: { maxSteps: botSteps, maxSpendUsd: botSpend },
            routine: { maxSteps: routineSteps, maxSpendUsd: routineSpend },
            defaults: {
              interactiveMaxSteps,
              interactiveMaxSpendUsd,
              routineMaxSteps,
              routineMaxSpendUsd,
            },
          });

          const defaultSteps = isRoutine ? routineMaxSteps : interactiveMaxSteps;
          const defaultSpend = isRoutine
            ? routineMaxSpendUsd
            : interactiveMaxSpendUsd;

          expect(resolved.maxSteps).toBe(
            routineSteps ?? botSteps ?? defaultSteps,
          );
          expect(resolved.maxSpendUsd).toBe(
            routineSpend ?? botSpend ?? defaultSpend,
          );
        },
      ),
    );
  });
});

describe('resolveEffectiveGroupRunBudget', () => {
  it('locks the minimum non-null cap across selected responders and falls back to server defaults when all inherit', () => {
    expect(
      resolveEffectiveGroupRunBudget({
        isRoutine: false,
        responders: [
          { maxSteps: null, maxSpendUsd: null },
          { maxSteps: undefined, maxSpendUsd: undefined },
        ],
      }),
    ).toEqual({
      maxSteps: 50,
      maxSpendUsd: null,
    });

    expect(
      resolveEffectiveGroupRunBudget({
        isRoutine: false,
        responders: [
          { maxSteps: 40, maxSpendUsd: 3.5 },
          { maxSteps: null, maxSpendUsd: 1.25 },
          { maxSteps: 15, maxSpendUsd: null },
        ],
      }),
    ).toEqual({
      maxSteps: 15,
      maxSpendUsd: 1.25,
    });

    // Routine override takes precedence over responder overrides
    expect(
      resolveEffectiveGroupRunBudget({
        isRoutine: true,
        responders: [
          { maxSteps: 40, maxSpendUsd: 3.5 },
          { maxSteps: 15, maxSpendUsd: 1.25 },
        ],
        routine: { maxSteps: 10, maxSpendUsd: 0.75 },
      }),
    ).toEqual({
      maxSteps: 10,
      maxSpendUsd: 0.75,
    });

    // Routine with null overrides and inheriting responders uses routine defaults
    expect(
      resolveEffectiveGroupRunBudget({
        isRoutine: true,
        responders: [{ maxSteps: null, maxSpendUsd: null }],
        routine: { maxSteps: null, maxSpendUsd: null },
      }),
    ).toEqual({
      maxSteps: 20,
      maxSpendUsd: 1,
    });
  });

  it('property: interactive Group budget is order-independent and equals min non-null cap or default', async () => {
    const responderArb = fc.record({
      maxSteps: fc.option(fc.integer({ min: 1, max: 200 }), { nil: null }),
      maxSpendUsd: fc.option(
        fc.integer({ min: 1, max: 100_000 }).map((cents) => cents / 100),
        { nil: null },
      ),
    });

    await fc.assert(
      fc.property(
        fc.array(responderArb, { minLength: 0, maxLength: 8 }),
        (responders) => {
          const forward = resolveEffectiveGroupRunBudget({
            isRoutine: false,
            responders,
          });
          const reversed = resolveEffectiveGroupRunBudget({
            isRoutine: false,
            responders: [...responders].reverse(),
          });
          expect(forward).toEqual(reversed);

          const nonNullSteps = responders
            .map((r) => r.maxSteps)
            .filter((v): v is number => v !== null);
          const nonNullSpend = responders
            .map((r) => r.maxSpendUsd)
            .filter((v): v is number => v !== null);

          expect(forward.maxSteps).toBe(
            nonNullSteps.length > 0 ? Math.min(...nonNullSteps) : 50,
          );
          expect(forward.maxSpendUsd).toBe(
            nonNullSpend.length > 0 ? Math.min(...nonNullSpend) : null,
          );
        },
      ),
    );
  });
});

describe('hashToolInput', () => {
  it('produces identical hashes regardless of object key insertion order', () => {
    const a = { z: 1, a: { c: true, b: [1, { y: 2, x: 3 }] } };
    const b = { a: { b: [1, { x: 3, y: 2 }], c: true }, z: 1 };
    expect(hashToolInput(a)).toBe(hashToolInput(b));
    expect(hashToolInput({ a: 1, b: undefined })).toBe(hashToolInput({ a: 1 }));
    expect(hashToolInput({ a: 1 })).not.toBe(hashToolInput({ a: 2 }));
  });

  it('handles circular references without throwing', () => {
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    expect(() => hashToolInput(circular)).not.toThrow();
    expect(hashToolInput(circular)).toHaveLength(64);
  });

  it('property: key permutation of plain objects yields identical hash', async () => {
    const pairArb = fc.array(
      fc.tuple(
        fc.string({ minLength: 1, maxLength: 8 }),
        fc.oneof(fc.integer(), fc.string(), fc.boolean(), fc.constant(null)),
      ),
      { minLength: 1, maxLength: 10 },
    );

    await fc.assert(
      fc.property(pairArb, (entries) => {
        const unique = new Map(entries);
        const forward = Object.fromEntries([...unique.entries()]);
        const reversed = Object.fromEntries([...unique.entries()].reverse());
        expect(hashToolInput(forward)).toBe(hashToolInput(reversed));
      }),
    );
  });
});

describe('RunBudgetGuard', () => {
  it('counts tool steps across main thread and subagents and grants initialEffectiveMaxSteps on continue', async () => {
    const approvals: RunBudgetApprovalRequest[] = [];
    const decisions: Array<'continue' | 'stop'> = ['continue', 'stop'];
    const guard = new RunBudgetGuard({
      maxSteps: 3,
      maxSpendUsd: 2.5,
      requestApproval: async (req) => {
        approvals.push(req);
        return decisions.shift() ?? 'stop';
      },
    });

    // 1 main + 2 subagent calls consume the initial cap of 3
    expect(
      (await guard.beforeToolUse({ toolName: 'read', toolInput: { n: 1 } })).allow,
    ).toBe(true);
    expect(
      (
        await guard.beforeToolUse({
          toolName: 'read',
          toolInput: { n: 2 },
          agentId: 'sub-a',
        })
      ).allow,
    ).toBe(true);
    expect(
      (
        await guard.beforeToolUse({
          toolName: 'read',
          toolInput: { n: 3 },
          agentId: 'sub-b',
        })
      ).allow,
    ).toBe(true);
    expect(guard.stepsUsed).toBe(3);
    expect(approvals).toHaveLength(0);

    // 4th call pauses for step_cap; Continue grants +3 (initialMaxSteps) => cap becomes 6
    const fourth = await guard.beforeToolUse({
      toolName: 'read',
      toolInput: { n: 4 },
      agentId: 'sub-a',
    });
    expect(fourth.allow).toBe(true);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      reason: 'step_cap',
      stepsUsed: 3,
      stepCap: 3,
      stepGrant: 3,
      laneId: 'sub-a',
    });
    expect(guard.effectiveMaxSteps).toBe(6);
    expect(guard.stepsUsed).toBe(4);

    // Calls 5 & 6 run without pausing
    expect(
      (await guard.beforeToolUse({ toolName: 'read', toolInput: { n: 5 } })).allow,
    ).toBe(true);
    expect(
      (await guard.beforeToolUse({ toolName: 'read', toolInput: { n: 6 } })).allow,
    ).toBe(true);
    expect(approvals).toHaveLength(1);

    // 7th call pauses again; Stop latches RunBudgetStopInfo and does not increment stepsUsed
    const seventh = await guard.beforeToolUse({
      toolName: 'read',
      toolInput: { n: 7 },
    });
    expect(seventh.allow).toBe(false);
    expect(approvals).toHaveLength(2);
    expect(approvals[1]).toMatchObject({
      reason: 'step_cap',
      stepsUsed: 6,
      stepCap: 6,
      stepGrant: 3,
    });
    expect(guard.stepsUsed).toBe(6);
    expect(guard.getBudgetStop()).toMatchObject({
      reason: 'step_cap',
      stepsUsed: 6,
      stepCap: 6,
      spendCapUsd: 2.5,
    });

    // Subsequent calls immediately reject without requesting another approval
    const eighth = await guard.beforeToolUse({
      toolName: 'read',
      toolInput: { n: 8 },
    });
    expect(eighth.allow).toBe(false);
    expect(approvals).toHaveLength(2);
  });

  it('tracks identical-call loops independently per lane and resets only the triggering lane on continue', async () => {
    expect(DEFAULT_LOOP_IDENTICAL_CALL_THRESHOLD).toBe(3);
    const approvals: RunBudgetApprovalRequest[] = [];
    const guard = new RunBudgetGuard({
      maxSteps: 50,
      maxSpendUsd: null,
      requestApproval: async (req) => {
        approvals.push(req);
        return 'continue';
      },
    });

    // Main lane: 2 identical calls with different key order => no pause yet
    await guard.beforeToolUse({ toolName: 'search', toolInput: { a: 1, b: 2 } });
    await guard.beforeToolUse({ toolName: 'search', toolInput: { b: 2, a: 1 } });
    // Subagent lane: 2 identical calls => independent lane, no pause yet
    await guard.beforeToolUse({
      toolName: 'search',
      toolInput: { a: 1, b: 2 },
      agentId: 'sub-1',
    });
    await guard.beforeToolUse({
      toolName: 'search',
      toolInput: { b: 2, a: 1 },
      agentId: 'sub-1',
    });
    expect(approvals).toHaveLength(0);

    // 3rd consecutive identical call on main lane triggers loop_identical_call
    const mainThird = await guard.beforeToolUse({
      toolName: 'search',
      toolInput: { a: 1, b: 2 },
    });
    expect(mainThird.allow).toBe(true);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      reason: 'loop_identical_call',
      laneId: 'main',
      consecutiveCount: 3,
    });
    // Loop continue does NOT expand step cap
    expect(guard.effectiveMaxSteps).toBe(50);

    // Main lane streak was reset (now at 1 for the just-admitted call), so 1 more identical call passes
    await guard.beforeToolUse({ toolName: 'search', toolInput: { a: 1, b: 2 } });
    expect(approvals).toHaveLength(1);

    // Subagent lane was NOT reset, so its next identical call is its 3rd and triggers!
    await guard.beforeToolUse({
      toolName: 'search',
      toolInput: { a: 1, b: 2 },
      agentId: 'sub-1',
    });
    expect(approvals).toHaveLength(2);
    expect(approvals[1]).toMatchObject({
      reason: 'loop_identical_call',
      laneId: 'sub-1',
    });
  });

  it('tracks consecutive tool errors per lane, resets on success, and supports custom thresholds', async () => {
    expect(DEFAULT_LOOP_CONSECUTIVE_ERROR_THRESHOLD).toBe(5);
    const approvals: RunBudgetApprovalRequest[] = [];
    const guard = new RunBudgetGuard({
      maxSteps: 50,
      maxSpendUsd: null,
      loopThresholds: { consecutiveErrorThreshold: 3 },
      requestApproval: async (req) => {
        approvals.push(req);
        return 'stop';
      },
    });

    // 2 errors on main + 2 errors on sub-1 => neither reaches threshold 3
    guard.recordToolFailure({});
    guard.recordToolFailure({});
    guard.recordToolFailure({ agentId: 'sub-1' });
    guard.recordToolFailure({ agentId: 'sub-1' });

    // Success on main resets main's error streak
    guard.recordToolSuccess({});
    guard.recordToolFailure({});
    expect(
      (await guard.beforeToolUse({ toolName: 'bash', toolInput: { cmd: 'ls' } }))
        .allow,
    ).toBe(true);
    expect(approvals).toHaveLength(0);

    // 3rd consecutive error on sub-1 trips sub-1's next tool call
    guard.recordToolFailure({ agentId: 'sub-1' });
    const blocked = await guard.beforeToolUse({
      toolName: 'bash',
      toolInput: { cmd: 'pwd' },
      agentId: 'sub-1',
    });
    expect(blocked.allow).toBe(false);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      reason: 'loop_consecutive_errors',
      laneId: 'sub-1',
      consecutiveCount: 3,
    });
    expect(guard.getBudgetStop()?.reason).toBe('loop_consecutive_errors');
  });

  it('enforces single-flight approval locking across concurrent hooks (1 approval, 1 extension)', async () => {
    let approvalCount = 0;
    let resolveApproval!: (decision: 'continue' | 'stop') => void;

    const guard = new RunBudgetGuard({
      maxSteps: 2,
      maxSpendUsd: null,
      requestApproval: () => {
        approvalCount += 1;
        return new Promise<'continue' | 'stop'>((resolve) => {
          resolveApproval = resolve;
        });
      },
    });

    // Exhaust initial 2 steps
    await guard.beforeToolUse({ toolName: 'a', toolInput: { i: 1 } });
    await guard.beforeToolUse({ toolName: 'b', toolInput: { i: 2 } });

    // Fire two concurrent PreToolUse hooks while at step cap
    const p1 = guard.beforeToolUse({
      toolName: 'c',
      toolInput: { i: 3 },
      agentId: 'sub-1',
    });
    const p2 = guard.beforeToolUse({
      toolName: 'd',
      toolInput: { i: 4 },
      agentId: 'sub-2',
    });

    // Allow microtasks to run; only ONE approval should be in flight
    await Promise.resolve();
    expect(approvalCount).toBe(1);

    resolveApproval('continue');
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.allow).toBe(true);
    expect(r2.allow).toBe(true);
    expect(approvalCount).toBe(1);
    // Only ONE extension grant (+2 => cap is 4, NOT 6)
    expect(guard.effectiveMaxSteps).toBe(4);
    expect(guard.stepsUsed).toBe(4);
  });

  it('single-flight stop unblocks all concurrent waiters with the latched budgetStop and zero extra approvals', async () => {
    let approvalCount = 0;
    let resolveApproval!: (decision: 'continue' | 'stop') => void;

    const guard = new RunBudgetGuard({
      maxSteps: 1,
      maxSpendUsd: null,
      requestApproval: () => {
        approvalCount += 1;
        return new Promise<'continue' | 'stop'>((resolve) => {
          resolveApproval = resolve;
        });
      },
    });

    await guard.beforeToolUse({ toolName: 'a', toolInput: { i: 1 } });

    const p1 = guard.beforeToolUse({ toolName: 'b', toolInput: { i: 2 } });
    const p2 = guard.beforeToolUse({
      toolName: 'c',
      toolInput: { i: 3 },
      agentId: 'sub-1',
    });

    await Promise.resolve();
    expect(approvalCount).toBe(1);

    resolveApproval('stop');
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.allow).toBe(false);
    expect(r2.allow).toBe(false);
    expect(r1.stopInfo).toEqual(r2.stopInfo);
    expect(approvalCount).toBe(1);
    expect(guard.stepsUsed).toBe(1);
  });

  it('treats rejected approval promises (timeout/abort) as stop and keeps first latched budgetStop immutable', async () => {
    const guard = new RunBudgetGuard({
      maxSteps: 1,
      maxSpendUsd: 1,
      requestApproval: async () => {
        throw new Error('Approval timed out');
      },
    });

    await guard.beforeToolUse({ toolName: 'a', toolInput: { i: 1 } });
    const res = await guard.beforeToolUse({ toolName: 'b', toolInput: { i: 2 } });
    expect(res.allow).toBe(false);
    expect(res.stopInfo?.reason).toBe('step_cap');

    // Subsequent latch attempt cannot overwrite the first latched stop
    const later = guard.latchBudgetStop({
      reason: 'spend_cap',
      stepsUsed: 1,
      summary: 'later stop should be ignored',
    });
    expect(later.reason).toBe('step_cap');
    expect(guard.getBudgetStop()?.reason).toBe('step_cap');
  });

  it('tracks Group query-local spend ledger accurately without floating-point dust', () => {
    const uncapped = new RunBudgetGuard({ maxSteps: 10, maxSpendUsd: null });
    expect(uncapped.getRemainingSpendUsd()).toBeNull();
    expect(uncapped.isSpendExhausted()).toBe(false);
    uncapped.recordStepSpendUsd(0.5);
    expect(uncapped.getSpentUsd()).toBe(0.5);
    expect(uncapped.getRemainingSpendUsd()).toBeNull();

    const capped = new RunBudgetGuard({ maxSteps: 10, maxSpendUsd: 0.6 });
    expect(capped.getRemainingSpendUsd()).toBe(0.6);
    capped.recordStepSpendUsd(0.1);
    capped.recordStepSpendUsd(0.2);
    expect(capped.getSpentUsd()).toBe(0.3);
    expect(capped.getRemainingSpendUsd()).toBe(0.3);
    expect(capped.isSpendExhausted()).toBe(false);

    // 0.1 + 0.2 + 0.3 in IEEE-754 is 0.6000000000000001; ledger must cleanly hit 0
    capped.recordStepSpendUsd(0.3);
    expect(capped.getSpentUsd()).toBe(0.6);
    expect(capped.getRemainingSpendUsd()).toBe(0);
    expect(capped.isSpendExhausted()).toBe(true);

    // Ignores non-finite or non-positive values
    capped.recordStepSpendUsd(-5);
    capped.recordStepSpendUsd(Number.NaN);
    expect(capped.getSpentUsd()).toBe(0.6);
  });

  it('property: Group spend ledger remaining is always clamped to [0, cap] and monotonically non-increasing', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }).map((c) => c / 100),
        fc.array(
          fc.integer({ min: 0, max: 2_000 }).map((c) => c / 1000),
          { minLength: 0, maxLength: 20 },
        ),
        (capUsd, stepCosts) => {
          const guard = new RunBudgetGuard({
            maxSteps: 50,
            maxSpendUsd: capUsd,
          });
          let prevRemaining = guard.getRemainingSpendUsd()!;
          let totalMicro = 0;

          for (const cost of stepCosts) {
            guard.recordStepSpendUsd(cost);
            totalMicro += Math.round(cost * 1_000_000);
            const nextRemaining = guard.getRemainingSpendUsd()!;
            expect(nextRemaining).toBeGreaterThanOrEqual(0);
            expect(nextRemaining).toBeLessThanOrEqual(prevRemaining);
            prevRemaining = nextRemaining;
          }

          const expectedRemaining = Math.max(
            0,
            Math.round((capUsd - totalMicro / 1_000_000) * 1e6) / 1e6,
          );
          expect(guard.getRemainingSpendUsd()).toBeCloseTo(expectedRemaining, 6);
          expect(guard.isSpendExhausted()).toBe(expectedRemaining <= 0);
        },
      ),
    );
  });

  it('property: shared step counter across arbitrary main and subagent tool sequences matches admitted calls', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 10 }),
        fc.array(
          fc.record({
            agentId: fc.option(fc.constantFrom('sub-1', 'sub-2', 'sub-3'), {
              nil: undefined,
            }),
            toolName: fc.constantFrom('read', 'write', 'search', 'exec'),
            seq: fc.integer({ min: 1, max: 1000 }),
          }),
          { minLength: 1, maxLength: 25 },
        ),
        async (maxSteps, calls) => {
          let approvalCalls = 0;
          const guard = new RunBudgetGuard({
            maxSteps,
            maxSpendUsd: null,
            requestApproval: async () => {
              approvalCalls += 1;
              return 'stop';
            },
          });

          let admitted = 0;
          for (let i = 0; i < calls.length; i += 1) {
            const call = calls[i]!;
            const res = await guard.beforeToolUse({
              toolName: call.toolName,
              toolInput: { seq: i }, // distinct input so only step_cap triggers
              agentId: call.agentId,
            });
            if (res.allow) {
              admitted += 1;
            } else {
              break;
            }
          }

          expect(admitted).toBe(Math.min(maxSteps, calls.length));
          expect(guard.stepsUsed).toBe(admitted);
          if (calls.length > maxSteps) {
            expect(approvalCalls).toBe(1);
            expect(guard.getBudgetStop()?.reason).toBe('step_cap');
          } else {
            expect(approvalCalls).toBe(0);
            expect(guard.getBudgetStop()).toBeNull();
          }
        },
      ),
    );
  });
});

describe('RunBudgetGuard edge cases', () => {
  it('re-checks cap for queued waiters when stepGrant only covers part of the wave', async () => {
    let approvalCount = 0;
    const resolvers: Array<(d: 'continue' | 'stop') => void> = [];
    const guard = new RunBudgetGuard({
      maxSteps: 1,
      maxSpendUsd: null,
      requestApproval: () => {
        approvalCount += 1;
        return new Promise<'continue' | 'stop'>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    await guard.beforeToolUse({ toolName: 't0', toolInput: { n: 0 } });

    const p1 = guard.beforeToolUse({ toolName: 't1', toolInput: { n: 1 } });
    const p2 = guard.beforeToolUse({ toolName: 't2', toolInput: { n: 2 } });
    const p3 = guard.beforeToolUse({ toolName: 't3', toolInput: { n: 3 } });

    await Promise.resolve();
    expect(approvalCount).toBe(1);

    // First approval grants +1 step (cap 1 -> 2): only ONE waiter can proceed; the other two hit cap again as a single-flight wave
    resolvers[0]!('continue');
    const r1 = await p1;
    expect(r1.allow).toBe(true);
    expect(guard.effectiveMaxSteps).toBe(2);
    expect(guard.stepsUsed).toBe(2);

    await Promise.resolve();
    expect(approvalCount).toBe(2);

    resolvers[1]!('stop');
    const [r2, r3] = await Promise.all([p2, p3]);
    expect(r2.allow).toBe(false);
    expect(r3.allow).toBe(false);
    expect(approvalCount).toBe(2);
  });

  it('does not latch budgetStop when externally aborted before any budget threshold trips', async () => {
    const guard = new RunBudgetGuard({ maxSteps: 10, maxSpendUsd: null });
    const ac = new AbortController();
    ac.abort();

    const res = await guard.beforeToolUse({
      toolName: 'read',
      toolInput: { p: 1 },
      signal: ac.signal,
    });
    expect(res.allow).toBe(false);
    expect(res.stopInfo).toBeUndefined();
    expect(guard.getBudgetStop()).toBeNull();
    expect(guard.stepsUsed).toBe(0);
  });

  it('resets loop streak alongside step grant when step_cap and identical-call threshold coincide', async () => {
    let approvalCount = 0;
    const guard = new RunBudgetGuard({
      maxSteps: 2,
      maxSpendUsd: null,
      requestApproval: async () => {
        approvalCount += 1;
        return 'continue';
      },
    });

    await guard.beforeToolUse({ toolName: 'poll', toolInput: { id: 1 } });
    await guard.beforeToolUse({ toolName: 'poll', toolInput: { id: 1 } });

    // 3rd identical call ALSO hits step_cap (2/2): a single Continue must admit it without a second prompt
    const third = await guard.beforeToolUse({
      toolName: 'poll',
      toolInput: { id: 1 },
    });
    expect(third.allow).toBe(true);
    expect(approvalCount).toBe(1);
    expect(guard.effectiveMaxSteps).toBe(4);
    expect(guard.stepsUsed).toBe(3);
  });
});

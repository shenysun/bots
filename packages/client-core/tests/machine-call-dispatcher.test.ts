import {
  MACHINE_CALL_ARGS_MAX_BYTES,
  MACHINE_CALL_RESULT_MAX_BYTES,
  type MachineCallResultFrame,
} from '@bots/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  MachineCallDispatcher,
  MachineToolExecutionError,
} from '../src/machine-call-dispatcher.js';

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 10));
}

describe('MachineCallDispatcher', () => {
  it('enforces idempotency tombstone across duplicate callIds, TTL expiry, and bounded capacity', async () => {
    let now = 1_000;
    let execCount = 0;
    const sent: MachineCallResultFrame[] = [];

    const dispatcher = new MachineCallDispatcher({
      tombstoneMaxEntries: 2,
      tombstoneTtlMs: 500,
      clock: () => now,
      sendResult: (frame) => sent.push(frame),
      toolHandler: async (_tool, args) => {
        execCount += 1;
        return { count: execCount, tag: args.tag };
      },
    });
    dispatcher.setGeneration(1);
    dispatcher.setRemoteUseEnabled(true);

    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'c1',
      generation: 1,
      tool: 'read_file',
      args: { path: 'a.txt', tag: 'first' },
    });
    await flushMicrotasks();
    expect(execCount).toBe(1);
    expect(sent).toHaveLength(1);

    // Duplicate callId within TTL replays cached result without re-executing
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'c1',
      generation: 1,
      tool: 'read_file',
      args: { path: 'a.txt', tag: 'replay' },
    });
    await flushMicrotasks();
    expect(execCount).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);

    // Insert c2 and c3 -> evicts c1 because maxEntries = 2
    now = 1_100;
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'c2',
      generation: 1,
      tool: 'read_file',
      args: { path: 'b.txt' },
    });
    await flushMicrotasks();
    now = 1_200;
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'c3',
      generation: 1,
      tool: 'read_file',
      args: { path: 'c.txt' },
    });
    await flushMicrotasks();
    expect(execCount).toBe(3);

    // c1 was evicted, so it runs again; c3 is still cached
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'c3',
      generation: 1,
      tool: 'read_file',
      args: { path: 'c.txt' },
    });
    await flushMicrotasks();
    expect(execCount).toBe(3);

    // Advance past TTL -> c3 expires and runs again
    now = 2_000;
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'c3',
      generation: 1,
      tool: 'read_file',
      args: { path: 'c.txt' },
    });
    await flushMicrotasks();
    expect(execCount).toBe(4);
  });

  it('rejects results exceeding the 4 MiB byte budget with PAYLOAD_TOO_LARGE', async () => {
    const sent: MachineCallResultFrame[] = [];
    const dispatcher = new MachineCallDispatcher({
      sendResult: (frame) => sent.push(frame),
      toolHandler: async () => ({
        blob: 'x'.repeat(MACHINE_CALL_RESULT_MAX_BYTES + 100),
      }),
    });
    dispatcher.setGeneration(2);
    dispatcher.setRemoteUseEnabled(true);

    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'big-res',
      generation: 2,
      tool: 'read_file',
      args: { path: 'huge.txt' },
    });
    await flushMicrotasks();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'machine.call.result',
      callId: 'big-res',
      generation: 2,
      ok: false,
      error: { code: 'PAYLOAD_TOO_LARGE' },
    });
  });

  it('aborts in-flight calls on machine.cancel and when remoteUseEnabled becomes false', async () => {
    const sent: MachineCallResultFrame[] = [];
    const abortedCalls: string[] = [];

    const dispatcher = new MachineCallDispatcher({
      sendResult: (frame) => sent.push(frame),
      toolHandler: (_tool, _args, ctx) =>
        new Promise((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            abortedCalls.push(ctx.callId);
            reject(
              ctx.signal.reason instanceof Error
                ? ctx.signal.reason
                : new MachineToolExecutionError('EXECUTION_ERROR', 'aborted'),
            );
          });
        }),
    });
    dispatcher.setGeneration(1);
    dispatcher.setRemoteUseEnabled(true);

    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'call-a',
      generation: 1,
      tool: 'shell',
      args: { command: 'sleep 10' },
    });
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'call-b',
      generation: 1,
      tool: 'shell',
      args: { command: 'sleep 10' },
    });

    dispatcher.handleCancel({
      type: 'machine.cancel',
      callId: 'call-a',
      generation: 1,
      reason: 'User stopped run',
    });
    await flushMicrotasks();
    expect(abortedCalls).toEqual(['call-a']);
    expect(sent[0]).toMatchObject({
      callId: 'call-a',
      ok: false,
      error: { code: 'EXECUTION_ERROR', message: 'User stopped run' },
    });

    dispatcher.setRemoteUseEnabled(false);
    await flushMicrotasks();
    expect(abortedCalls).toEqual(['call-a', 'call-b']);
    expect(dispatcher.inFlightCount).toBe(0);
  });

  it('ignores duplicate in-flight callIds, generation mismatches, and aborts in-flight calls on resetConnection', async () => {
    const sent: MachineCallResultFrame[] = [];
    const abortedCalls: string[] = [];
    let execCount = 0;
    let releaseFirst = (): void => {};

    const dispatcher = new MachineCallDispatcher({
      sendResult: (frame) => sent.push(frame),
      toolHandler: (_tool, _args, ctx) => {
        execCount += 1;
        if (ctx.callId === 'in-flight-1') {
          return new Promise((resolve) => {
            releaseFirst = () => resolve({ done: true });
          });
        }
        return new Promise((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            abortedCalls.push(ctx.callId);
            reject(
              ctx.signal.reason instanceof Error
                ? ctx.signal.reason
                : new MachineToolExecutionError('EXECUTION_ERROR', 'reset'),
            );
          });
        });
      },
    });
    dispatcher.setGeneration(5);
    dispatcher.setRemoteUseEnabled(true);

    // Generation mismatch on call & cancel is ignored
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'wrong-gen',
      generation: 4,
      tool: 'read_file',
      args: { path: 'a.txt' },
    });
    expect(execCount).toBe(0);

    // Start in-flight call and send duplicate while still running
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'in-flight-1',
      generation: 5,
      tool: 'read_file',
      args: { path: 'a.txt' },
    });
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'in-flight-1',
      generation: 5,
      tool: 'read_file',
      args: { path: 'a.txt' },
    });
    expect(execCount).toBe(1);
    expect(dispatcher.inFlightCount).toBe(1);

    // Generation mismatch on cancel does not abort in-flight-1
    dispatcher.handleCancel({
      type: 'machine.cancel',
      callId: 'in-flight-1',
      generation: 4,
      reason: 'stale cancel',
    });
    expect(dispatcher.inFlightCount).toBe(1);

    releaseFirst();
    await flushMicrotasks();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ callId: 'in-flight-1', ok: true });

    // resetConnection aborts any in-flight call
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'reset-me',
      generation: 5,
      tool: 'shell',
      args: { command: 'sleep 10' },
    });
    expect(dispatcher.inFlightCount).toBe(1);
    dispatcher.resetConnection();
    await flushMicrotasks();
    expect(abortedCalls).toEqual(['reset-me']);
    expect(dispatcher.inFlightCount).toBe(0);
  });

  it('evicts tombstones by total byte budget and rejects inbound args exceeding 256 KiB', async () => {
    let execCount = 0;
    const sent: MachineCallResultFrame[] = [];

    const dispatcher = new MachineCallDispatcher({
      tombstoneMaxEntries: 100,
      tombstoneMaxBytes: 1_024,
      sendResult: (frame) => sent.push(frame),
      toolHandler: async (_tool, args) => {
        execCount += 1;
        return { payload: String(args.tag ?? ''), count: execCount };
      },
    });
    dispatcher.setGeneration(1);
    dispatcher.setRemoteUseEnabled(true);

    // First entry (~600 bytes) fits within 1024-byte budget
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'b1',
      generation: 1,
      tool: 'read_file',
      args: { path: 'a.txt', tag: 'x'.repeat(550) },
    });
    await flushMicrotasks();
    expect(execCount).toBe(1);

    // Second entry (~600 bytes) pushes total > 1024 -> evicts b1
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'b2',
      generation: 1,
      tool: 'read_file',
      args: { path: 'b.txt', tag: 'y'.repeat(550) },
    });
    await flushMicrotasks();
    expect(execCount).toBe(2);

    // b1 was evicted by byte budget so it re-executes
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'b1',
      generation: 1,
      tool: 'read_file',
      args: { path: 'a.txt', tag: 'short' },
    });
    await flushMicrotasks();
    expect(execCount).toBe(3);

    // Inbound args > 256 KiB are rejected without invoking toolHandler
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'oversized-args',
      generation: 1,
      tool: 'write_file',
      args: { path: 'big.txt', content: 'z'.repeat(MACHINE_CALL_ARGS_MAX_BYTES + 1) },
    });
    await flushMicrotasks();
    expect(execCount).toBe(3);
    const rejected = sent.find((f) => f.callId === 'oversized-args');
    expect(rejected).toMatchObject({
      callId: 'oversized-args',
      ok: false,
      error: { code: 'PAYLOAD_TOO_LARGE' },
    });
  });

  it('cleans up inFlight after grace timeout when toolHandler ignores AbortSignal on cancel', async () => {
    vi.useFakeTimers();
    try {
      const dispatcher = new MachineCallDispatcher({
        sendResult: () => undefined,
        toolHandler: () => new Promise(() => undefined),
      });
      dispatcher.setGeneration(1);
      dispatcher.setRemoteUseEnabled(true);

      dispatcher.handleCall({
        type: 'machine.call',
        callId: 'hung-call',
        generation: 1,
        tool: 'shell',
        args: { command: 'sleep 999' },
      });
      expect(dispatcher.inFlightCount).toBe(1);

      dispatcher.handleCancel({
        type: 'machine.cancel',
        callId: 'hung-call',
        generation: 1,
        reason: 'user aborted',
      });
      expect(dispatcher.inFlightCount).toBe(1);

      vi.advanceTimersByTime(2_000);
      expect(dispatcher.inFlightCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards secretEnv on MachineToolCallContext and enforces combined args + secretEnv budget without leaking secret values', async () => {
    const sent: MachineCallResultFrame[] = [];
    const seenContexts: Array<Record<string, string> | undefined> = [];
    const secretVal = 'sec_test_alpha_9911223344';

    const dispatcher = new MachineCallDispatcher({
      sendResult: (frame) => sent.push(frame),
      toolHandler: async (_tool, _args, ctx) => {
        seenContexts.push(
          ctx.secretEnv ? { ...ctx.secretEnv } : undefined,
        );
        return { exitCode: 0, stdout: 'ok', stderr: '', stdoutTruncated: false, stderrTruncated: false, cwd: '/tmp' };
      },
    });
    dispatcher.setGeneration(1);
    dispatcher.setRemoteUseEnabled(true);

    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'secret-ctx-ok',
      generation: 1,
      tool: 'shell',
      args: { command: 'echo ok' },
      secretEnv: { API_TOKEN: secretVal },
    });
    await flushMicrotasks();

    expect(seenContexts).toEqual([{ API_TOKEN: secretVal }]);
    expect(sent[0]).toMatchObject({ callId: 'secret-ctx-ok', ok: true });

    // Args alone fit inside 256 KiB, but args + secretEnv exceeds 256 KiB -> PAYLOAD_TOO_LARGE
    const largeSecret = `sec_test_big_${'k'.repeat(2_000)}`;
    const pad = 'a'.repeat(MACHINE_CALL_ARGS_MAX_BYTES - 500);
    dispatcher.handleCall({
      type: 'machine.call',
      callId: 'secret-budget-overflow',
      generation: 1,
      tool: 'shell',
      args: { command: pad },
      secretEnv: { BIG_KEY: largeSecret },
    });
    await flushMicrotasks();

    expect(seenContexts).toHaveLength(1);
    const rejected = sent.find((f) => f.callId === 'secret-budget-overflow');
    expect(rejected).toMatchObject({
      callId: 'secret-budget-overflow',
      ok: false,
      error: { code: 'PAYLOAD_TOO_LARGE' },
    });
    expect(JSON.stringify(rejected)).not.toContain(largeSecret);
    expect(JSON.stringify(rejected)).not.toContain('sec_test_big_');
  });

  it('scrubs typed results and errors before result budget enforcement and Tombstone recording', async () => {
    const sent: MachineCallResultFrame[] = [];
    let execCount = 0;
    const secretVal = 'sec_test_tombstone_778899';

    const dispatcher = new MachineCallDispatcher({
      sendResult: (frame) => sent.push(frame),
      toolHandler: async (tool, args) => {
        execCount += 1;
        if (args.mode === 'error') {
          throw new MachineToolExecutionError(
            'EXECUTION_ERROR',
            `Command failed with token=${secretVal}`,
          );
        }
        if (args.mode === 'overflow') {
          return {
            content: `${secretVal}${'x'.repeat(MACHINE_CALL_RESULT_MAX_BYTES + 128)}`,
          };
        }
        if (tool === 'shell') {
          return {
            exitCode: 0,
            stdout: `raw=${secretVal} url=${encodeURIComponent(secretVal)}`,
            stderr: `err=${secretVal}`,
            stdoutTruncated: false,
            stderrTruncated: false,
            cwd: '/tmp',
          };
        }
        return { content: `file=${secretVal}` };
      },
    });
    dispatcher.setGeneration(3);
    dispatcher.setRemoteUseEnabled(true);

    // 1. Typed shell result is scrubbed before sending and on Tombstone replay
    const shellCall = {
      type: 'machine.call' as const,
      callId: 'scrub-shell',
      generation: 3,
      tool: 'shell' as const,
      args: { command: 'echo $MY_SECRET' },
      secretEnv: { MY_SECRET: secretVal },
    };
    dispatcher.handleCall(shellCall);
    await flushMicrotasks();
    // Replay same callId -> must serve scrubbed Tombstone without re-executing
    dispatcher.handleCall(shellCall);
    await flushMicrotasks();

    expect(execCount).toBe(1);
    expect(sent).toHaveLength(2);
    for (const frame of [sent[0]!, sent[1]!]) {
      expect(frame).toMatchObject({
        callId: 'scrub-shell',
        ok: true,
        result: {
          stdout: 'raw=[REDACTED:MY_SECRET] url=[REDACTED:MY_SECRET]',
          stderr: 'err=[REDACTED:MY_SECRET]',
        },
      });
      expect(JSON.stringify(frame)).not.toContain(secretVal);
    }

    // 2. Thrown error message is scrubbed before sending and on Tombstone replay
    const errCall = {
      type: 'machine.call' as const,
      callId: 'scrub-err',
      generation: 3,
      tool: 'shell' as const,
      args: { command: 'fail', mode: 'error' },
      secretEnv: { MY_SECRET: secretVal },
    };
    dispatcher.handleCall(errCall);
    await flushMicrotasks();
    dispatcher.handleCall(errCall);
    await flushMicrotasks();

    expect(execCount).toBe(2);
    const errFrames = sent.filter((f) => f.callId === 'scrub-err');
    expect(errFrames).toHaveLength(2);
    for (const frame of errFrames) {
      expect(frame).toMatchObject({
        callId: 'scrub-err',
        ok: false,
        error: {
          code: 'EXECUTION_ERROR',
          message: 'Command failed with token=[REDACTED:MY_SECRET]',
        },
      });
      expect(JSON.stringify(frame)).not.toContain(secretVal);
    }

    // 3. >4 MiB result containing secret fails closed with secret-free PAYLOAD_TOO_LARGE
    const overflowCall = {
      type: 'machine.call' as const,
      callId: 'scrub-overflow',
      generation: 3,
      tool: 'read_file' as const,
      args: { path: 'huge.txt', mode: 'overflow' },
      secretEnv: { MY_SECRET: secretVal },
    };
    dispatcher.handleCall(overflowCall);
    await flushMicrotasks();
    dispatcher.handleCall(overflowCall);
    await flushMicrotasks();

    expect(execCount).toBe(3);
    const overflowFrames = sent.filter((f) => f.callId === 'scrub-overflow');
    expect(overflowFrames).toHaveLength(2);
    for (const frame of overflowFrames) {
      expect(frame).toMatchObject({
        callId: 'scrub-overflow',
        ok: false,
        error: { code: 'PAYLOAD_TOO_LARGE' },
      });
      expect(JSON.stringify(frame)).not.toContain(secretVal);
    }
  });
});

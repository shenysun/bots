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
});

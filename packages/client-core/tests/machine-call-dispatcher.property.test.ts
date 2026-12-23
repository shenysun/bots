import type { MachineCallResultFrame } from '@bots/protocol';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MachineCallDispatcher } from '../src/machine-call-dispatcher.js';

const FC_OPTS = { seed: 5205, numRuns: 100 } as const;

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('MachineCallDispatcher Tombstone & Connection Generation property invariants', () => {
  it('silently ignores every machine.call and machine.cancel with a mismatched generation', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 100 }),
        fc.array(
          fc.record({
            kind: fc.constantFrom('call' as const, 'cancel' as const),
            callId: fc.stringMatching(/^c[0-9]{1,3}$/),
            generation: fc.integer({ min: 1, max: 100 }),
          }),
          { minLength: 1, maxLength: 20 },
        ),
        async (currentGen, frames) => {
          let handlerCalls = 0;
          const sent: MachineCallResultFrame[] = [];
          const dispatcher = new MachineCallDispatcher({
            sendResult: (frame) => sent.push(frame),
            toolHandler: async () => {
              handlerCalls += 1;
              return { ok: true };
            },
          });
          dispatcher.setGeneration(currentGen);
          dispatcher.setRemoteUseEnabled(true);

          for (const item of frames) {
            if (item.generation === currentGen) continue;
            if (item.kind === 'call') {
              dispatcher.handleCall({
                type: 'machine.call',
                callId: item.callId,
                generation: item.generation,
                tool: 'read_file',
                args: { path: 'a.txt' },
              });
            } else {
              dispatcher.handleCancel({
                type: 'machine.cancel',
                callId: item.callId,
                generation: item.generation,
                reason: 'stale',
              });
            }
          }
          await flushMicrotasks();

          expect(handlerCalls).toBe(0);
          expect(sent).toHaveLength(0);
          expect(dispatcher.inFlightCount).toBe(0);
        },
      ),
      FC_OPTS,
    );
  });

  it('enforces idempotent Tombstone replay, capacity/byte bounds, and TTL eviction', async () => {
    type Step =
      | { kind: 'call'; callId: string; payloadSize: number }
      | { kind: 'advance'; deltaMs: number }
      | { kind: 'bumpGen' };

    const arbStep: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        kind: fc.constant('call' as const),
        callId: fc.constantFrom('c1', 'c2', 'c3', 'c4', 'c5'),
        payloadSize: fc.integer({ min: 1, max: 120 }),
      }),
      fc.record({
        kind: fc.constant('advance' as const),
        deltaMs: fc.integer({ min: 0, max: 600 }),
      }),
      fc.record({ kind: fc.constant('bumpGen' as const) }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 300, max: 900 }),
        fc.integer({ min: 200, max: 600 }),
        fc.array(arbStep, { minLength: 1, maxLength: 25 }),
        async (maxEntries, maxBytes, ttlMs, steps) => {
          let now = 1_000;
          let gen = 1;
          const sent: MachineCallResultFrame[] = [];
          const execCountByCallId = new Map<string, number>();

          const expected = new Map<
            string,
            { settledAt: number; bytes: number; resultPayload: unknown }
          >();
          let expectedBytes = 0;

          const pruneModel = (t: number) => {
            for (const [k, entry] of expected) {
              if (t - entry.settledAt >= ttlMs) {
                expected.delete(k);
                expectedBytes -= entry.bytes;
              } else {
                break;
              }
            }
          };

          const dispatcher = new MachineCallDispatcher({
            tombstoneMaxEntries: maxEntries,
            tombstoneMaxBytes: maxBytes,
            tombstoneTtlMs: ttlMs,
            clock: () => now,
            sendResult: (frame) => sent.push(frame),
            toolHandler: async (_tool, args) => {
              const callId = String(args.callId);
              const n = (execCountByCallId.get(callId) ?? 0) + 1;
              execCountByCallId.set(callId, n);
              return { execNum: n, pad: String(args.pad) };
            },
          });
          dispatcher.setGeneration(gen);
          dispatcher.setRemoteUseEnabled(true);

          for (const step of steps) {
            if (step.kind === 'advance') {
              now += step.deltaMs;
              continue;
            }
            if (step.kind === 'bumpGen') {
              gen += 1;
              dispatcher.setGeneration(gen);
              continue;
            }

            pruneModel(now);
            const prevCount = execCountByCallId.get(step.callId) ?? 0;
            const prevSentLen = sent.length;
            const cachedBefore = expected.get(step.callId);

            dispatcher.handleCall({
              type: 'machine.call',
              callId: step.callId,
              generation: gen,
              tool: 'read_file',
              args: { callId: step.callId, pad: 'x'.repeat(step.payloadSize) },
            });
            await flushMicrotasks();

            expect(sent.length).toBe(prevSentLen + 1);
            const emitted = sent[sent.length - 1]!;
            expect(emitted.generation).toBe(gen);
            expect(emitted.callId).toBe(step.callId);

            if (cachedBefore) {
              expect(execCountByCallId.get(step.callId) ?? 0).toBe(prevCount);
              expect(emitted.ok).toBe(true);
              if (emitted.ok) {
                expect(emitted.result).toEqual(cachedBefore.resultPayload);
              }
            } else {
              expect(execCountByCallId.get(step.callId) ?? 0).toBe(prevCount + 1);
              const bytes = new TextEncoder().encode(
                JSON.stringify(emitted),
              ).byteLength;

              while (
                expected.size > 0 &&
                (expected.size >= maxEntries ||
                  expectedBytes + bytes > maxBytes)
              ) {
                const oldest = expected.keys().next().value;
                if (oldest === undefined) break;
                const removed = expected.get(oldest);
                expected.delete(oldest);
                if (removed) expectedBytes -= removed.bytes;
              }
              expected.set(step.callId, {
                settledAt: now,
                bytes,
                resultPayload: emitted.ok ? emitted.result : null,
              });
              expectedBytes += bytes;

              expect(dispatcher.tombstoneBytes).toBe(expectedBytes);
              if (bytes <= maxBytes) {
                expect(dispatcher.tombstoneBytes).toBeLessThanOrEqual(maxBytes);
              }
            }

            expect(dispatcher.tombstoneBytes).toBeGreaterThanOrEqual(0);
          }

          // Advancing past TTL must evict all remaining tombstones on next call
          now += ttlMs + 1;
          const prevC1 = execCountByCallId.get('c1') ?? 0;
          dispatcher.handleCall({
            type: 'machine.call',
            callId: 'c1',
            generation: gen,
            tool: 'read_file',
            args: { callId: 'c1', pad: 'z' },
          });
          await flushMicrotasks();
          expect(execCountByCallId.get('c1') ?? 0).toBe(prevC1 + 1);
        },
      ),
      FC_OPTS,
    );
  });
});

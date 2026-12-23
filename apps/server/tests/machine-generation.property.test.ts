import type { MachineCallFrame } from '@bots/protocol';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MachineCallCoordinator } from '../src/ws/machine-call-coordinator.js';
import {
  MachineRegistry,
  type RegisteredMachineConnection,
} from '../src/ws/machine-registry.js';

const FC_OPTS = { seed: 5204, numRuns: 100 } as const;

interface FakeSocketState {
  readonly socket: WebSocket;
  readonly sentFrames: unknown[];
  closedWith: { code?: number; reason?: string } | null;
}

function createFakeOpenSocket(): FakeSocketState {
  const sentFrames: unknown[] = [];
  const state: FakeSocketState = {
    sentFrames,
    closedWith: null,
    socket: null as unknown as WebSocket,
  };
  const fake = {
    OPEN: 1,
    CLOSED: 3,
    readyState: 1,
    send(raw: string) {
      sentFrames.push(JSON.parse(raw));
    },
    close(code?: number, reason?: string) {
      fake.readyState = 3;
      state.closedWith = { code, reason };
    },
    terminate() {
      fake.readyState = 3;
    },
    once() {
      return fake;
    },
    off() {
      return fake;
    },
  };
  (state as { socket: WebSocket }).socket = fake as unknown as WebSocket;
  return state;
}

describe('Server MachineRegistry & MachineCallCoordinator Connection Generation invariants', () => {
  it('assigns strictly monotonic generations and fences stale unregisterIfMatch calls', async () => {
    type Op =
      | { kind: 'register'; userId: string; machineId: string }
      | { kind: 'staleUnregister'; userId: string; machineId: string; genDelta: number }
      | { kind: 'activeUnregister'; userId: string; machineId: string };

    const arbUser = fc.constantFrom('u1', 'u2');
    const arbMachine = fc.constantFrom('m1', 'm2', 'm3');
    const arbOp: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant('register' as const),
        userId: arbUser,
        machineId: arbMachine,
      }),
      fc.record({
        kind: fc.constant('staleUnregister' as const),
        userId: arbUser,
        machineId: arbMachine,
        genDelta: fc.integer({ min: 1, max: 5 }),
      }),
      fc.record({
        kind: fc.constant('activeUnregister' as const),
        userId: arbUser,
        machineId: arbMachine,
      }),
    );

    await fc.assert(
      fc.property(fc.array(arbOp, { minLength: 1, maxLength: 35 }), (ops) => {
        const registry = new MachineRegistry();
        let lastGeneration = 0;
        const active = new Map<string, RegisteredMachineConnection>();
        const supersededHistory = new Map<string, RegisteredMachineConnection[]>();

        for (let i = 0; i < ops.length; i += 1) {
          const op = ops[i]!;
          const key = `${op.userId}:${op.machineId}`;

          if (op.kind === 'register') {
            const fake = createFakeOpenSocket();
            const prev = active.get(key) ?? null;
            const { connection, superseded } = registry.register({
              userId: op.userId,
              machineId: op.machineId,
              sessionId: `sess-${i}`,
              connectionId: `conn-${i}`,
              socket: fake.socket,
            });

            expect(connection.generation).toBeGreaterThan(lastGeneration);
            lastGeneration = connection.generation;
            expect(superseded).toBe(prev);

            if (prev) {
              const list = supersededHistory.get(key) ?? [];
              list.push(prev);
              supersededHistory.set(key, list);
            }
            active.set(key, connection);
            expect(registry.isOnline(op.userId, op.machineId)).toBe(true);
            expect(registry.getConnection(op.userId, op.machineId)).toBe(
              connection,
            );
          } else if (op.kind === 'staleUnregister') {
            const current = active.get(key);
            const pastList = supersededHistory.get(key) ?? [];
            for (const stale of pastList) {
              // Superseded socket + superseded generation must never clear newer registration
              expect(
                registry.unregisterIfMatch(
                  op.userId,
                  op.machineId,
                  stale.socket,
                  stale.generation,
                ),
              ).toBe(false);
            }
            if (current) {
              // Active socket with wrong generation must never clear registration
              const wrongGen = Math.max(0, current.generation - op.genDelta);
              if (wrongGen !== current.generation) {
                expect(
                  registry.unregisterIfMatch(
                    op.userId,
                    op.machineId,
                    current.socket,
                    wrongGen,
                  ),
                ).toBe(false);
              }
              // Wrong socket with active generation must never clear registration
              const rogueSocket = createFakeOpenSocket().socket;
              expect(
                registry.unregisterIfMatch(
                  op.userId,
                  op.machineId,
                  rogueSocket,
                  current.generation,
                ),
              ).toBe(false);
              expect(registry.getConnection(op.userId, op.machineId)).toBe(
                current,
              );
            }
          } else {
            const current = active.get(key);
            if (current) {
              expect(
                registry.unregisterIfMatch(
                  op.userId,
                  op.machineId,
                  current.socket,
                  current.generation,
                ),
              ).toBe(true);
              active.delete(key);
              expect(registry.isOnline(op.userId, op.machineId)).toBe(false);
              expect(registry.getConnection(op.userId, op.machineId)).toBeNull();
            }
          }
        }
      }),
      FC_OPTS,
    );
  });

  it('fences stale-generation and cross-identity machine.call.result frames in MachineCallCoordinator', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }),
        fc.array(
          fc.record({
            frameGenOffset: fc.integer({ min: -3, max: 3 }),
            connGenOffset: fc.integer({ min: -3, max: 3 }),
            wrongUser: fc.boolean(),
            wrongMachine: fc.boolean(),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        fc.string({ minLength: 1, maxLength: 32 }),
        async (reconnectCount, staleAttempts, expectedOutput) => {
          const repository = new InMemoryBotsRepository();
          const registry = new MachineRegistry();
          const coordinator = new MachineCallCoordinator({
            repository,
            machineRegistry: registry,
            defaultCallTimeoutMs: 30_000,
          });

          try {
            const userId = 'user-1';
            const machineId = 'machine-1';
            await repository.upsertDesktopHost({
              userId,
              machineId,
              label: 'Dev Mac',
              platform: 'darwin',
              arch: 'arm64',
              appVersion: '0.1.0',
            });
            await repository.updateDesktopHostRemoteUse(userId, machineId, true);

            let latestConn!: RegisteredMachineConnection;
            let latestSocket!: FakeSocketState;
            for (let r = 0; r < reconnectCount; r += 1) {
              latestSocket = createFakeOpenSocket();
              latestConn = registry.register({
                userId,
                machineId,
                sessionId: `s-${r}`,
                connectionId: `c-${r}`,
                socket: latestSocket.socket,
              }).connection;
            }

            const callPromise = coordinator.call({
              userId,
              machineId,
              tool: 'read_file',
              args: { path: 'hello.txt' },
              expectedGeneration: latestConn.generation,
            });

            // Wait for verifyCallableConnection's repository lookup to dispatch frame
            await Promise.resolve();
            await Promise.resolve();

            const outbound = latestSocket.sentFrames[0] as MachineCallFrame;
            expect(outbound.type).toBe('machine.call');
            expect(outbound.generation).toBe(latestConn.generation);
            expect(coordinator.pendingCount).toBe(1);

            for (const attempt of staleAttempts) {
              const frameGen = Math.max(
                1,
                latestConn.generation + attempt.frameGenOffset,
              );
              const connGen = Math.max(
                1,
                latestConn.generation + attempt.connGenOffset,
              );
              const isActuallyValid =
                !attempt.wrongUser &&
                !attempt.wrongMachine &&
                frameGen === latestConn.generation &&
                connGen === latestConn.generation;
              if (isActuallyValid) continue;

              const spoofedConn: RegisteredMachineConnection = {
                ...latestConn,
                userId: attempt.wrongUser ? 'other-user' : userId,
                machineId: attempt.wrongMachine ? 'other-machine' : machineId,
                generation: connGen,
              };
              coordinator.handleCallResult(spoofedConn, {
                type: 'machine.call.result',
                callId: outbound.callId,
                generation: frameGen,
                ok: true,
                result: { poisoned: true },
              });
              expect(coordinator.pendingCount).toBe(1);
            }

            // Aborting a non-matching generation must leave the active call untouched
            coordinator.abortMachineCalls(userId, machineId, {
              reason: 'stale disconnect',
              sendCancel: false,
              generation: latestConn.generation + 1,
            });
            expect(coordinator.pendingCount).toBe(1);

            // Matching generation + identity settles the active call cleanly
            coordinator.handleCallResult(latestConn, {
              type: 'machine.call.result',
              callId: outbound.callId,
              generation: latestConn.generation,
              ok: true,
              result: { content: expectedOutput },
            });

            expect(coordinator.pendingCount).toBe(0);
            await expect(callPromise).resolves.toEqual({
              content: expectedOutput,
            });
          } finally {
            coordinator.dispose();
          }
        },
      ),
      FC_OPTS,
    );
  });
});

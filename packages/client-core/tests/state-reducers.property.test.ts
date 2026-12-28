import type {
  ArtifactSummaryDto,
  BotDto,
  ChatMessageDto,
  DesktopHostDto,
  GroupDto,
  RoutineDto,
  SkillDto,
} from '@bots/protocol';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  reduceArtifactDeleted,
  reduceArtifactDetailCached,
  reduceArtifactUpdated,
} from '../src/bots-client-artifacts.js';
import {
  reduceRoutineDeleted,
  reduceRoutineUpserted,
} from '../src/bots-client-routines.js';
import {
  reduceSkillDeleted,
  reduceSkillsUpdated,
} from '../src/bots-client-skills.js';
import {
  INITIAL_CLIENT_STATE,
  applyClientStatePatch,
  reduceBotCreated,
  reduceBotDeleted,
  reduceBotsMerged,
  reduceExecutionTargetUpdated,
  reduceGroupDeleted,
  reduceGroupUpserted,
  reduceMachineUpserted,
  type ClientState,
} from '../src/bots-client-state.js';
import {
  runCompleted,
  runFailed,
  runStarted,
  subagentUpdated,
  textDelta,
  thinkingDelta,
  toolApprovalRequested,
  toolApprovalResolved,
  toolCompleted,
  toolStarted,
  type RunSyncState,
} from '../src/run-events.js';

const FC_OPTS = { seed: 5206, numRuns: 100 } as const;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function makeBot(id: string, isDefault = false): BotDto {
  const ts = '2026-01-01T00:00:00.000Z';
  return {
    id,
    userId: 'u1',
    name: `Bot ${id}`,
    description: '',
    avatar: 'spark',
    systemPrompt: 'sys',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: ['sk-1'],
    secretIds: [],
    isDefault,
    createdAt: ts,
    updatedAt: ts,
  };
}

function makeGroup(id: string): GroupDto {
  const ts = '2026-01-01T00:00:00.000Z';
  return {
    id,
    userId: 'u1',
    name: `Group ${id}`,
    description: '',
    memberBotIds: ['b1'],
    createdAt: ts,
    updatedAt: ts,
  };
}

function makeMachine(machineId: string, online: boolean): DesktopHostDto {
  const ts = '2026-01-01T00:00:00.000Z';
  return {
    id: `host-${machineId}`,
    machineId,
    label: `Host ${machineId}`,
    platform: 'darwin',
    arch: 'arm64',
    appVersion: '0.1.0',
    online,
    remoteUseEnabled: true,
    lastSeenAt: ts,
    createdAt: ts,
    updatedAt: ts,
  };
}

function makeArtifact(
  id: string,
  version: number,
  updatedAt: string,
): ArtifactSummaryDto {
  return {
    id,
    title: `Artifact ${id}`,
    kind: 'html',
    currentVersion: version,
    pinned: false,
    summary: null,
    sourceSessionId: 'b1',
    creatorBotId: 'b1',
    lastAuthorBotId: 'b1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
  };
}

function makeRoutine(id: string, enabled: boolean): RoutineDto {
  const ts = '2026-01-01T00:00:00.000Z';
  return {
    id,
    userId: 'u1',
    name: `Routine ${id}`,
    prompt: 'check status',
    target: { type: 'bot', id: 'b1' },
    trigger: {
      kind: 'schedule',
      scheduleKind: 'cron',
      cron: '*/15 * * * *',
      timezone: 'UTC',
    },
    enabled,
    nextRunAt: ts,
    lastRunAt: null,
    lastRunStatus: null,
    lastError: null,
    consecutiveFailures: 0,
    createdAt: ts,
    updatedAt: ts,
  };
}

function makeSkill(id: string, mountedBotIds: string[]): SkillDto {
  const ts = '2026-01-01T00:00:00.000Z';
  return {
    id,
    name: `Skill ${id}`,
    slug: `skill-${id}`,
    description: 'desc',
    content: '# Skill',
    mountedBotIds,
    createdAt: ts,
    updatedAt: ts,
  };
}

function makeMessage(
  id: string,
  role: 'user' | 'assistant',
  content: string,
): ChatMessageDto {
  return {
    id,
    role,
    content,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('@bots/client-core state immutability & run-events property invariants', () => {
  it('never mutates frozen ClientState across reducer sequences and preserves unique IDs & clean deletes', async () => {
    type StateOp =
      | { kind: 'botCreated'; id: string; isDefault: boolean }
      | { kind: 'botsMerged'; ids: string[] }
      | { kind: 'botDeleted'; id: string }
      | { kind: 'groupUpserted'; id: string }
      | { kind: 'groupDeleted'; id: string }
      | { kind: 'machineUpserted'; id: string; online: boolean }
      | { kind: 'artifactUpdated'; id: string; version: number; tsSuffix: number }
      | { kind: 'artifactCached'; id: string; version: number; tsSuffix: number }
      | { kind: 'artifactDeleted'; id: string }
      | { kind: 'routineUpserted'; id: string; enabled: boolean }
      | { kind: 'routineDeleted'; id: string }
      | { kind: 'skillsUpdated'; ids: string[] }
      | { kind: 'skillDeleted'; id: string }
      | { kind: 'targetUpdated'; status: 'ready' | 'sleeping' | 'connected' };

    const arbBotId = fc.constantFrom('b1', 'b2', 'b3');
    const arbGroupId = fc.constantFrom('g1', 'g2');
    const arbMachineId = fc.constantFrom('m1', 'm2');
    const arbArtifactId = fc.constantFrom('a1', 'a2', 'a3');
    const arbRoutineId = fc.constantFrom('r1', 'r2');
    const arbSkillId = fc.constantFrom('sk-1', 'sk-2');

    const arbStateOp: fc.Arbitrary<StateOp> = fc.oneof(
      fc.record({
        kind: fc.constant('botCreated' as const),
        id: arbBotId,
        isDefault: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant('botsMerged' as const),
        ids: fc.uniqueArray(arbBotId, { minLength: 1, maxLength: 3 }),
      }),
      fc.record({ kind: fc.constant('botDeleted' as const), id: arbBotId }),
      fc.record({ kind: fc.constant('groupUpserted' as const), id: arbGroupId }),
      fc.record({ kind: fc.constant('groupDeleted' as const), id: arbGroupId }),
      fc.record({
        kind: fc.constant('machineUpserted' as const),
        id: arbMachineId,
        online: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant('artifactUpdated' as const),
        id: arbArtifactId,
        version: fc.integer({ min: 1, max: 60 }),
        tsSuffix: fc.integer({ min: 10, max: 59 }),
      }),
      fc.record({
        kind: fc.constant('artifactCached' as const),
        id: arbArtifactId,
        version: fc.integer({ min: 1, max: 60 }),
        tsSuffix: fc.integer({ min: 10, max: 59 }),
      }),
      fc.record({
        kind: fc.constant('artifactDeleted' as const),
        id: arbArtifactId,
      }),
      fc.record({
        kind: fc.constant('routineUpserted' as const),
        id: arbRoutineId,
        enabled: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant('routineDeleted' as const),
        id: arbRoutineId,
      }),
      fc.record({
        kind: fc.constant('skillsUpdated' as const),
        ids: fc.uniqueArray(arbSkillId, { minLength: 0, maxLength: 2 }),
      }),
      fc.record({ kind: fc.constant('skillDeleted' as const), id: arbSkillId }),
      fc.record({
        kind: fc.constant('targetUpdated' as const),
        status: fc.constantFrom(
          'ready' as const,
          'sleeping' as const,
          'connected' as const,
        ),
      }),
    );

    await fc.assert(
      fc.property(fc.array(arbStateOp, { minLength: 1, maxLength: 30 }), (ops) => {
        let state: ClientState = deepFreeze(
          structuredClone({
            ...INITIAL_CLIENT_STATE,
            messagesBySessionId: {
              b1: [makeMessage('m1', 'user', 'hi')],
              g1: [makeMessage('m2', 'user', 'hello group')],
            },
            chatErrorBySessionId: { b1: 'err', g1: 'err' },
          }),
        );

        for (const op of ops) {
          let patch: Partial<ClientState> = {};

          switch (op.kind) {
            case 'botCreated':
              patch = reduceBotCreated(state, {
                bot: deepFreeze(makeBot(op.id, op.isDefault)),
              });
              break;
            case 'botsMerged':
              patch = reduceBotsMerged(
                state,
                deepFreeze(op.ids.map((id) => makeBot(id))),
              );
              break;
            case 'botDeleted':
              patch = reduceBotDeleted(state, op.id).patch;
              break;
            case 'groupUpserted':
              patch = reduceGroupUpserted(state, deepFreeze(makeGroup(op.id)));
              break;
            case 'groupDeleted':
              patch = reduceGroupDeleted(state, op.id).patch;
              break;
            case 'machineUpserted':
              patch = {
                machines: reduceMachineUpserted(
                  state.machines,
                  deepFreeze(makeMachine(op.id, op.online)),
                ),
              };
              break;
            case 'artifactUpdated': {
              const updatedAt = `2026-01-01T00:00:${op.tsSuffix}.000Z`;
              patch = reduceArtifactUpdated(
                state,
                deepFreeze({ artifact: makeArtifact(op.id, op.version, updatedAt) }),
              );
              break;
            }
            case 'artifactCached': {
              const updatedAt = `2026-01-01T00:00:${op.tsSuffix}.000Z`;
              const artifact = makeArtifact(op.id, op.version, updatedAt);
              patch = reduceArtifactDetailCached(
                state,
                deepFreeze({
                  artifact,
                  revision: {
                    artifactId: op.id,
                    version: op.version,
                    content: '<p>ok</p>',
                    summary: null,
                    authorBotId: 'b1',
                    createdAt: updatedAt,
                  },
                  availableVersions: [op.version],
                }),
              );
              break;
            }
            case 'artifactDeleted':
              patch = reduceArtifactDeleted(state, op.id);
              break;
            case 'routineUpserted':
              patch = reduceRoutineUpserted(
                state,
                deepFreeze(makeRoutine(op.id, op.enabled)),
              );
              break;
            case 'routineDeleted':
              patch = reduceRoutineDeleted(state, op.id);
              break;
            case 'skillsUpdated':
              patch = reduceSkillsUpdated(
                deepFreeze(op.ids.map((id) => makeSkill(id, ['b1', 'b2']))),
              );
              break;
            case 'skillDeleted':
              patch = reduceSkillDeleted(state, op.id);
              break;
            case 'targetUpdated':
              patch = reduceExecutionTargetUpdated(
                state,
                deepFreeze({
                  status: {
                    kind:
                      op.status === 'connected'
                        ? 'desktop_host'
                        : 'cloud_sandbox',
                    status: op.status,
                    label: 'Target',
                  },
                }),
              );
              break;
          }

          state = deepFreeze(applyClientStatePatch(state, patch, true));

          expect(new Set(state.bots.map((b) => b.id)).size).toBe(
            state.bots.length,
          );
          expect(new Set(state.groups.map((g) => g.id)).size).toBe(
            state.groups.length,
          );
          expect(new Set(state.machines.map((m) => m.machineId)).size).toBe(
            state.machines.length,
          );
          expect(new Set(state.artifacts.map((a) => a.id)).size).toBe(
            state.artifacts.length,
          );
          expect(new Set(state.routines.map((r) => r.id)).size).toBe(
            state.routines.length,
          );

          for (let i = 1; i < state.artifacts.length; i += 1) {
            expect(
              state.artifacts[i - 1]!.updatedAt.localeCompare(
                state.artifacts[i]!.updatedAt,
              ),
            ).toBeGreaterThanOrEqual(0);
          }

          if (op.kind === 'botDeleted') {
            expect(state.messagesBySessionId[op.id]).toBeUndefined();
            expect(state.activeRunBySessionId[op.id]).toBeUndefined();
            expect(state.pendingMessageBySessionId[op.id]).toBeUndefined();
            expect(state.chatErrorBySessionId[op.id]).toBeUndefined();
            expect(state.botMemoriesByBotId[op.id]).toBeUndefined();
            expect(state.selectedSessionId).not.toBe(op.id);
          }
          if (op.kind === 'groupDeleted') {
            expect(state.messagesBySessionId[op.id]).toBeUndefined();
            expect(state.activeRunBySessionId[op.id]).toBeUndefined();
            expect(state.pendingMessageBySessionId[op.id]).toBeUndefined();
            expect(state.chatErrorBySessionId[op.id]).toBeUndefined();
            expect(state.selectedSessionId).not.toBe(op.id);
          }
          if (op.kind === 'artifactDeleted') {
            expect(
              Object.keys(state.artifactRevisionsByKey).some((k) =>
                k.startsWith(`${op.id}:`),
              ),
            ).toBe(false);
          }
        }
      }),
      FC_OPTS,
    );
  });

  it('enforces run-events seq monotonicity, duplicate/gap handling, and frozen-input immutability', async () => {
    type RunStep =
      | { kind: 'thinking'; delta: string; seqMode: 'next' | 'dup' | 'gap' }
      | { kind: 'text'; delta: string; seqMode: 'next' | 'dup' | 'gap' }
      | { kind: 'toolStart'; toolId: string; seqMode: 'next' | 'dup' | 'gap' }
      | { kind: 'approvalReq'; toolId: string; seqMode: 'next' | 'dup' | 'gap' }
      | {
          kind: 'approvalRes';
          toolId: string;
          outcome: 'allow_once' | 'deny' | 'cancelled';
          seqMode: 'next' | 'dup' | 'gap';
        }
      | { kind: 'toolDone'; toolId: string; seqMode: 'next' | 'dup' | 'gap' }
      | { kind: 'subagent'; taskId: string; seqMode: 'next' | 'dup' | 'gap' };

    const arbSeqMode = fc.constantFrom(
      'next' as const,
      'next' as const,
      'dup' as const,
      'gap' as const,
    );
    const arbChunk = fc.stringMatching(/^[a-z0-9 ]{1,12}$/);
    const arbToolId = fc.constantFrom('t1', 't2');

    const arbRunStep: fc.Arbitrary<RunStep> = fc.oneof(
      fc.record({
        kind: fc.constant('thinking' as const),
        delta: arbChunk,
        seqMode: arbSeqMode,
      }),
      fc.record({
        kind: fc.constant('text' as const),
        delta: arbChunk,
        seqMode: arbSeqMode,
      }),
      fc.record({
        kind: fc.constant('toolStart' as const),
        toolId: arbToolId,
        seqMode: arbSeqMode,
      }),
      fc.record({
        kind: fc.constant('approvalReq' as const),
        toolId: arbToolId,
        seqMode: arbSeqMode,
      }),
      fc.record({
        kind: fc.constant('approvalRes' as const),
        toolId: arbToolId,
        outcome: fc.constantFrom(
          'allow_once' as const,
          'deny' as const,
          'cancelled' as const,
        ),
        seqMode: arbSeqMode,
      }),
      fc.record({
        kind: fc.constant('toolDone' as const),
        toolId: arbToolId,
        seqMode: arbSeqMode,
      }),
      fc.record({
        kind: fc.constant('subagent' as const),
        taskId: fc.constantFrom('sub-1', 'sub-2'),
        seqMode: arbSeqMode,
      }),
    );

    await fc.assert(
      fc.property(
        fc.array(arbRunStep, { minLength: 1, maxLength: 24 }),
        fc.constantFrom('complete' as const, 'fail' as const),
        (steps, terminal) => {
          const sessionId = 'bot-1';
          const runId = 'run-1';
          const initial: RunSyncState = deepFreeze({
            messagesBySessionId: {},
            activeRunBySessionId: {},
            pendingMessageBySessionId: {},
            chatErrorBySessionId: {},
          });

          const startOut = runStarted(
            initial,
            deepFreeze({
              sessionId,
              runId,
              botId: 'bot-1',
              userMessage: makeMessage('u-1', 'user', 'hello'),
            }),
            1,
          );
          expect(startOut.state).not.toBeNull();
          expect(startOut.followUp).toBeNull();

          let state: RunSyncState = deepFreeze({
            ...initial,
            ...startOut.state,
          });
          let expectedSeq = 1;
          let expectedThinking = '';
          let expectedContent = '';

          for (const step of steps) {
            const seq =
              step.seqMode === 'next'
                ? expectedSeq + 1
                : step.seqMode === 'dup'
                  ? expectedSeq
                  : expectedSeq + 2;

            let outcome;
            switch (step.kind) {
              case 'thinking':
                outcome = thinkingDelta(
                  state,
                  deepFreeze({ sessionId, runId, delta: step.delta }),
                  seq,
                );
                break;
              case 'text':
                outcome = textDelta(
                  state,
                  deepFreeze({ sessionId, runId, delta: step.delta }),
                  seq,
                );
                break;
              case 'toolStart':
                outcome = toolStarted(
                  state,
                  deepFreeze({
                    sessionId,
                    runId,
                    toolCallId: step.toolId,
                    name: 'shell',
                    summary: 'shell: ls',
                  }),
                  seq,
                );
                break;
              case 'approvalReq':
                outcome = toolApprovalRequested(
                  state,
                  deepFreeze({
                    sessionId,
                    runId,
                    toolCallId: step.toolId,
                    approvalId: `apr-${step.toolId}`,
                    category: 'shell',
                    machineId: 'm1',
                    machineLabel: 'Mac',
                    toolName: 'shell',
                    summary: 'shell: ls',
                    expiresAt: '2026-01-01T00:05:00.000Z',
                  }),
                  seq,
                );
                break;
              case 'approvalRes':
                outcome = toolApprovalResolved(
                  state,
                  deepFreeze({
                    sessionId,
                    runId,
                    toolCallId: step.toolId,
                    approvalId: `apr-${step.toolId}`,
                    outcome: step.outcome,
                  }),
                  seq,
                );
                break;
              case 'toolDone':
                outcome = toolCompleted(
                  state,
                  deepFreeze({
                    sessionId,
                    runId,
                    toolCallId: step.toolId,
                    name: 'shell',
                    summary: 'done',
                  }),
                  seq,
                );
                break;
              case 'subagent':
                outcome = subagentUpdated(
                  state,
                  deepFreeze({
                    sessionId,
                    runId,
                    task: {
                      taskId: step.taskId,
                      title: 'Inspect',
                      status: 'running',
                      startedAt: '2026-01-01T00:00:00.000Z',
                    },
                  }),
                  seq,
                );
                break;
            }

            if (step.seqMode === 'dup') {
              expect(outcome).toEqual({ state: null, followUp: null });
            } else if (step.seqMode === 'gap') {
              expect(outcome).toEqual({
                state: null,
                followUp: {
                  kind: 'catchUp',
                  sessionId,
                  runId,
                  afterSeq: expectedSeq,
                },
              });
            } else {
              expect(outcome.followUp).toBeNull();
              expect(outcome.state).not.toBeNull();
              state = deepFreeze({ ...state, ...outcome.state });
              expectedSeq += 1;
              if (step.kind === 'thinking') expectedThinking += step.delta;
              if (step.kind === 'text') expectedContent += step.delta;
              const active = state.activeRunBySessionId[sessionId]!;
              expect(active.lastSeq).toBe(expectedSeq);
              expect(active.thinking).toBe(expectedThinking);
              expect(active.content).toBe(expectedContent);
            }
          }

          const endOut =
            terminal === 'complete'
              ? runCompleted(
                  state,
                  deepFreeze({
                    sessionId,
                    runId,
                    message: makeMessage(
                      'a-1',
                      'assistant',
                      expectedContent || 'done',
                    ),
                  }),
                  expectedSeq + 1,
                )
              : runFailed(
                  state,
                  deepFreeze({
                    sessionId,
                    runId,
                    error: { code: 'INTERNAL_ERROR', message: 'boom' },
                  }),
                  expectedSeq + 1,
                );

          expect(endOut.state).not.toBeNull();
          const finalState = deepFreeze({ ...state, ...endOut.state });
          expect(finalState.activeRunBySessionId[sessionId]).toBeUndefined();
          if (terminal === 'fail') {
            expect(finalState.chatErrorBySessionId[sessionId]).toBe('boom');
          }
        },
      ),
      FC_OPTS,
    );
  });
});

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_MAX_CONTENT_BYTES,
  ArtifactContentSchema,
  ArtifactKindSchema,
  ArtifactSummaryDtoSchema,
  ChatMessageDtoSchema,
  ChatSendParamsSchema,
  ChatSubscribeResultSchema,
  DesktopHostDtoSchema,
  DesktopPlatformSchema,
  ErrorCodeSchema,
  ExecutionApprovalCategorySchema,
  ExecutionErrorCodeSchema,
  MAX_SHELL_TIMEOUT_MS,
  MachineCallFrameSchema,
  MachineCallResultFrameSchema,
  MachineCancelFrameSchema,
  MachineHelloFrameSchema,
  MachineToServerFrameSchema,
  MachineToolNameSchema,
  RoutineDtoSchema,
  RoutineLastRunStatusSchema,
  RoutineTargetTypeSchema,
  ServerToMachineFrameSchema,
  TRUNCATION_MARKER,
  WsFrameSchema,
  getArtifactContentByteLength,
  resolveShellTimeoutMs,
  truncateUtf8WithMarker,
  utf8ByteLength,
} from '../src/index.js';

const FC_OPTS = { seed: 5201, numRuns: 150 } as const;

const arbId = fc.stringMatching(/^[a-zA-Z0-9_-]{1,32}$/);
const arbIsoTimestamp = fc
  .integer({
    min: Date.UTC(2020, 0, 1),
    max: Date.UTC(2035, 11, 31),
  })
  .map((ms) => new Date(ms).toISOString());

// Safe single-line metadata strings matching NO_CONTROL_CHARS_REGEX and non-empty after trim
const arbSingleLine = (maxLength: number) =>
  fc
    .stringMatching(/^[a-zA-Z0-9._:/ -]{1,64}$/)
    .map((s) => s.slice(0, maxLength))
    .filter((s) => s.trim().length > 0);

const arbJsonSafeValue: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  val: fc.oneof(
    { maxDepth: 2 },
    fc.constant(null),
    fc.boolean(),
    fc.integer({ min: -100_000, max: 100_000 }),
    fc.string({ maxLength: 40 }),
    fc.array(tie('val'), { maxLength: 4 }),
    fc.dictionary(fc.stringMatching(/^[a-zA-Z_][a-zA-Z0-9_]{0,12}$/), tie('val'), {
      maxKeys: 4,
    }),
  ),
})).val;

const arbJsonRecord: fc.Arbitrary<Record<string, unknown>> = fc.dictionary(
  fc.stringMatching(/^[a-zA-Z_][a-zA-Z0-9_]{0,12}$/),
  arbJsonSafeValue,
  { maxKeys: 5 },
);

const arbDesktopHostDto = fc.record({
  id: arbId,
  machineId: arbSingleLine(64),
  label: arbSingleLine(120),
  platform: fc.constantFrom(...DesktopPlatformSchema.options),
  arch: arbSingleLine(32),
  appVersion: arbSingleLine(64),
  online: fc.boolean(),
  remoteUseEnabled: fc.boolean(),
  lastSeenAt: arbIsoTimestamp,
  createdAt: arbIsoTimestamp,
  updatedAt: arbIsoTimestamp,
});

const arbWsFrame = fc.oneof(
  fc.record({
    type: fc.constant('req' as const),
    id: arbId,
    method: fc.stringMatching(/^[a-z]+\.[a-zA-Z0-9.]+$/),
    params: fc.option(arbJsonRecord, { nil: undefined }),
  }),
  fc.record({
    type: fc.constant('res' as const),
    id: arbId,
    ok: fc.constant(true as const),
    data: fc.option(arbJsonSafeValue, { nil: undefined }),
  }),
  fc.record({
    type: fc.constant('res' as const),
    id: arbId,
    ok: fc.constant(false as const),
    error: fc.record({
      code: fc.constantFrom(...ErrorCodeSchema.options),
      message: fc.string({ minLength: 1, maxLength: 80 }),
    }),
  }),
  fc.record({
    type: fc.constant('event' as const),
    event: fc.stringMatching(/^[a-z]+\.[a-zA-Z0-9.]+$/),
    seq: fc.option(fc.integer({ min: 0, max: 100_000 }), { nil: undefined }),
    payload: arbJsonSafeValue,
  }),
);

const arbMachineToServerFrame = fc.oneof(
  fc.record({
    type: fc.constant('machine.hello' as const),
    machineId: arbSingleLine(64),
    label: arbSingleLine(120),
    platform: fc.constantFrom(...DesktopPlatformSchema.options),
    arch: arbSingleLine(32),
    appVersion: arbSingleLine(64),
    defaultCwd: fc.option(arbSingleLine(64), { nil: undefined }),
  }),
  fc.record({
    type: fc.constant('machine.pong' as const),
    ts: fc.integer({ min: 0, max: 2_000_000_000_000 }),
  }),
  fc.record({
    type: fc.constant('machine.remoteUse.set' as const),
    enabled: fc.boolean(),
  }),
  fc.record({
    type: fc.constant('machine.call.result' as const),
    callId: arbId,
    generation: fc.integer({ min: 1, max: 1_000_000 }),
    ok: fc.constant(true as const),
    result: arbJsonSafeValue,
  }),
  fc.record({
    type: fc.constant('machine.call.result' as const),
    callId: arbId,
    generation: fc.integer({ min: 1, max: 1_000_000 }),
    ok: fc.constant(false as const),
    error: fc.record({
      code: fc.constantFrom(...ExecutionErrorCodeSchema.options),
      message: fc.string({ maxLength: 100 }),
    }),
  }),
);

const arbServerToMachineFrame = fc.oneof(
  fc.record({
    type: fc.constant('machine.hello.ack' as const),
    machine: arbDesktopHostDto,
    generation: fc.integer({ min: 1, max: 1_000_000 }),
  }),
  fc.record({
    type: fc.constant('machine.ping' as const),
    ts: fc.integer({ min: 0, max: 2_000_000_000_000 }),
  }),
  fc.record({
    type: fc.constant('machine.remoteUse.updated' as const),
    machineId: arbSingleLine(64),
    remoteUseEnabled: fc.boolean(),
  }),
  fc.record({
    type: fc.constant('machine.call' as const),
    callId: arbId,
    generation: fc.integer({ min: 1, max: 1_000_000 }),
    tool: fc.constantFrom(...MachineToolNameSchema.options),
    args: arbJsonRecord,
    timeoutMs: fc.option(fc.integer({ min: 1, max: 600_000 }), {
      nil: undefined,
    }),
  }),
  fc.record({
    type: fc.constant('machine.cancel' as const),
    callId: arbId,
    generation: fc.integer({ min: 1, max: 1_000_000 }),
    reason: fc.option(fc.string({ maxLength: 100 }), { nil: undefined }),
  }),
  fc.record({
    type: fc.constant('machine.approval.requested' as const),
    approvalId: arbId,
    sessionId: arbId,
    runId: arbId,
    toolName: arbSingleLine(32),
    category: fc.constantFrom(...ExecutionApprovalCategorySchema.options),
    summary: fc.string({ maxLength: 120 }),
    expiresAt: arbIsoTimestamp,
  }),
);

const arbRoutineDto = fc.record({
  id: arbId,
  userId: arbId,
  name: arbSingleLine(80),
  prompt: fc.string({ minLength: 1, maxLength: 200 }),
  target: fc.record({
    type: fc.constantFrom(...RoutineTargetTypeSchema.options),
    id: arbId,
    mentionBotIds: fc.option(fc.array(arbId, { maxLength: 4 }), {
      nil: undefined,
    }),
  }),
  trigger: fc.oneof(
    fc.record({
      kind: fc.constant('schedule' as const),
      scheduleKind: fc.constant('cron' as const),
      cron: fc.constantFrom('*/5 * * * *', '0 9 * * *', '30 14 * * 1-5'),
      timezone: fc.constantFrom('UTC', 'Asia/Shanghai', 'America/New_York'),
    }),
    fc.record({
      kind: fc.constant('schedule' as const),
      scheduleKind: fc.constant('once' as const),
      runAt: arbIsoTimestamp,
      timezone: fc.constantFrom('UTC', 'Europe/London', 'Australia/Sydney'),
    }),
    fc.record({
      kind: fc.constant('webhook' as const),
      tokenPrefix: arbId,
      webhookUrl: fc.option(
        arbId.map((id) => `https://example.test/webhooks/routines/${id}`),
        { nil: undefined },
      ),
    }),
  ),
  enabled: fc.boolean(),
  nextRunAt: fc.option(arbIsoTimestamp, { nil: null }),
  lastRunAt: fc.option(arbIsoTimestamp, { nil: null }),
  lastRunStatus: fc.option(
    fc.constantFrom(...RoutineLastRunStatusSchema.options),
    { nil: null },
  ),
  lastError: fc.option(fc.string({ maxLength: 80 }), { nil: null }),
  consecutiveFailures: fc.integer({ min: 0, max: 100 }),
  createdAt: arbIsoTimestamp,
  updatedAt: arbIsoTimestamp,
});

const arbArtifactSummaryDto = fc.record({
  id: arbId,
  title: arbSingleLine(100),
  kind: fc.constantFrom(...ArtifactKindSchema.options),
  currentVersion: fc.integer({ min: 1, max: 500 }),
  pinned: fc.boolean(),
  summary: fc.option(fc.string({ maxLength: 120 }), { nil: null }),
  sourceSessionId: fc.option(arbId, { nil: null }),
  creatorBotId: arbId,
  lastAuthorBotId: arbId,
  createdAt: arbIsoTimestamp,
  updatedAt: arbIsoTimestamp,
});

const arbChatMessageDto = fc.record({
  id: arbId,
  role: fc.constantFrom('user' as const, 'assistant' as const),
  content: fc.string({ maxLength: 120 }),
  createdAt: arbIsoTimestamp,
});

const arbChatSubscribeResult = fc.oneof(
  fc.record({
    mode: fc.constant('replay' as const),
    sessionId: arbId,
    runId: arbId,
    toSeq: fc.integer({ min: 1, max: 10_000 }),
    active: fc.boolean(),
  }),
  fc.record({
    mode: fc.constant('resume' as const),
    sessionId: arbId,
    run: fc.record({
      runId: arbId,
      botId: arbId,
      userMessage: arbChatMessageDto,
      status: fc.constantFrom('thinking' as const, 'streaming' as const),
      thinking: fc.string({ maxLength: 80 }),
      content: fc.string({ maxLength: 120 }),
      toolCalls: fc.constant([]),
      seq: fc.integer({ min: 1, max: 10_000 }),
    }),
  }),
  fc.record({
    mode: fc.constant('snapshot' as const),
    sessionId: arbId,
    runId: fc.option(arbId, { nil: null }),
    status: fc.option(
      fc.constantFrom(
        'running' as const,
        'completed' as const,
        'cancelled' as const,
        'failed' as const,
      ),
      { nil: null },
    ),
  }),
);

describe('@bots/protocol property invariants', () => {
  it('round-trips WsFrameSchema, machine frames, and domain DTOs identically through JSON', async () => {
    await fc.assert(
      fc.property(arbWsFrame, (frame) => {
        const parsed = WsFrameSchema.parse(frame);
        const reparsed = WsFrameSchema.parse(JSON.parse(JSON.stringify(parsed)));
        expect(reparsed).toEqual(parsed);
      }),
      FC_OPTS,
    );

    await fc.assert(
      fc.property(arbMachineToServerFrame, (frame) => {
        const parsed = MachineToServerFrameSchema.parse(frame);
        const reparsed = MachineToServerFrameSchema.parse(
          JSON.parse(JSON.stringify(parsed)),
        );
        expect(reparsed).toEqual(parsed);
      }),
      FC_OPTS,
    );

    await fc.assert(
      fc.property(arbServerToMachineFrame, (frame) => {
        const parsed = ServerToMachineFrameSchema.parse(frame);
        const reparsed = ServerToMachineFrameSchema.parse(
          JSON.parse(JSON.stringify(parsed)),
        );
        expect(reparsed).toEqual(parsed);
      }),
      FC_OPTS,
    );

    await fc.assert(
      fc.property(
        arbRoutineDto,
        arbArtifactSummaryDto,
        arbChatSubscribeResult,
        arbChatMessageDto,
        arbDesktopHostDto,
        (routine, artifact, subscribeRes, message, host) => {
          const r1 = RoutineDtoSchema.parse(routine);
          expect(RoutineDtoSchema.parse(JSON.parse(JSON.stringify(r1)))).toEqual(r1);

          const a1 = ArtifactSummaryDtoSchema.parse(artifact);
          expect(
            ArtifactSummaryDtoSchema.parse(JSON.parse(JSON.stringify(a1))),
          ).toEqual(a1);

          const s1 = ChatSubscribeResultSchema.parse(subscribeRes);
          expect(
            ChatSubscribeResultSchema.parse(JSON.parse(JSON.stringify(s1))),
          ).toEqual(s1);

          const m1 = ChatMessageDtoSchema.parse(message);
          expect(
            ChatMessageDtoSchema.parse(JSON.parse(JSON.stringify(m1))),
          ).toEqual(m1);

          const h1 = DesktopHostDtoSchema.parse(host);
          expect(
            DesktopHostDtoSchema.parse(JSON.parse(JSON.stringify(h1))),
          ).toEqual(h1);
        },
      ),
      FC_OPTS,
    );
  });

  it('rejects malformed frames, control-char metadata, bad generations, and empty chat sends without throwing', async () => {
    const arbInvalidDiscriminant = fc
      .string({ maxLength: 32 })
      .filter(
        (t) =>
          ![
            'req',
            'res',
            'event',
            'machine.hello',
            'machine.pong',
            'machine.remoteUse.set',
            'machine.call.result',
            'machine.hello.ack',
            'machine.ping',
            'machine.remoteUse.updated',
            'machine.call',
            'machine.cancel',
            'machine.approval.requested',
          ].includes(t),
      );

    await fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.boolean(),
          fc.integer(),
          fc.string(),
          fc.array(fc.string(), { maxLength: 3 }),
          arbInvalidDiscriminant.map((type) => ({ type, id: 'x' })),
        ),
        (payload) => {
          expect(WsFrameSchema.safeParse(payload).success).toBe(false);
          expect(MachineToServerFrameSchema.safeParse(payload).success).toBe(
            false,
          );
          expect(ServerToMachineFrameSchema.safeParse(payload).success).toBe(
            false,
          );
          expect(RoutineDtoSchema.safeParse(payload).success).toBe(false);
        },
      ),
      FC_OPTS,
    );

    const arbControlChar = fc
      .oneof(fc.integer({ min: 0, max: 0x1f }), fc.constant(0x7f))
      .map((code) => String.fromCharCode(code));

    await fc.assert(
      fc.property(
        arbSingleLine(16),
        arbControlChar,
        arbSingleLine(16),
        fc.constantFrom(
          'machineId' as const,
          'label' as const,
          'arch' as const,
          'appVersion' as const,
          'defaultCwd' as const,
        ),
        (prefix, ctrl, suffix, field) => {
          const base = {
            type: 'machine.hello' as const,
            machineId: 'machine-1',
            label: 'Studio Mac',
            platform: 'darwin' as const,
            arch: 'arm64',
            appVersion: '0.1.0',
            defaultCwd: '/workspace',
          };
          const poisoned = { ...base, [field]: `${prefix}${ctrl}${suffix}` };
          expect(MachineHelloFrameSchema.safeParse(poisoned).success).toBe(false);
        },
      ),
      FC_OPTS,
    );

    await fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -1_000_000, max: 0 }),
          fc.double({ min: 0.01, max: 100, noNaN: true }).filter((n) => !Number.isInteger(n)),
        ),
        (badGen) => {
          expect(
            MachineCallFrameSchema.safeParse({
              type: 'machine.call',
              callId: 'c1',
              generation: badGen,
              tool: 'shell',
              args: {},
            }).success,
          ).toBe(false);
          expect(
            MachineCancelFrameSchema.safeParse({
              type: 'machine.cancel',
              callId: 'c1',
              generation: badGen,
            }).success,
          ).toBe(false);
          expect(
            MachineCallResultFrameSchema.safeParse({
              type: 'machine.call.result',
              callId: 'c1',
              generation: badGen,
              ok: true,
              result: null,
            }).success,
          ).toBe(false);
        },
      ),
      FC_OPTS,
    );

    await fc.assert(
      fc.property(
        arbId,
        fc.stringMatching(/^[ \t\r\n]{0,20}$/),
        fc.option(fc.constant([] as string[]), { nil: undefined }),
        (sessionId, whitespace, attachmentIds) => {
          expect(
            ChatSendParamsSchema.safeParse({
              sessionId,
              content: whitespace,
              ...(attachmentIds !== undefined ? { attachmentIds } : {}),
            }).success,
          ).toBe(false);
        },
      ),
      FC_OPTS,
    );
  });

  it('enforces ArtifactContentSchema UTF-8 byte ceiling and truncateUtf8WithMarker invariants', async () => {
    const arbUnicodePiece = fc.constantFrom(
      'a',
      'Z',
      'é',
      '中',
      '界',
      '🚀',
      '🧪',
      '\n',
    );
    const arbUnicodeText = fc
      .array(arbUnicodePiece, { minLength: 0, maxLength: 160 })
      .map((parts) => parts.join(''));
    const markerBytes = utf8ByteLength(TRUNCATION_MARKER);

    await fc.assert(
      fc.property(
        arbUnicodeText,
        fc.integer({ min: markerBytes, max: markerBytes + 200 }),
        (text, maxBytes) => {
          const originalBytes = utf8ByteLength(text);
          const result = truncateUtf8WithMarker(text, maxBytes);

          expect(utf8ByteLength(result.text)).toBeLessThanOrEqual(maxBytes);
          expect(result.truncated).toBe(originalBytes > maxBytes);
          expect(result.text.includes('\uFFFD')).toBe(false);
          if (!result.truncated) {
            expect(result.text).toBe(text);
          } else {
            expect(result.text.endsWith(TRUNCATION_MARKER)).toBe(true);
          }
        },
      ),
      FC_OPTS,
    );

    // Multibyte boundary around ARTIFACT_MAX_CONTENT_BYTES
    await fc.assert(
      fc.property(
        fc.constantFrom('a', 'é', '中', '🚀'),
        fc.integer({ min: -3, max: 3 }),
        (unit, deltaUnits) => {
          const unitBytes = getArtifactContentByteLength(unit);
          const countAtLimit = Math.floor(ARTIFACT_MAX_CONTENT_BYTES / unitBytes);
          const count = Math.max(1, countAtLimit + deltaUnits);
          const content = unit.repeat(count);
          const withinLimit =
            getArtifactContentByteLength(content) <= ARTIFACT_MAX_CONTENT_BYTES;
          expect(ArtifactContentSchema.safeParse(content).success).toBe(
            withinLimit,
          );
        },
      ),
      { seed: 5201, numRuns: 40 },
    );
  });

  it('validates resolveShellTimeoutMs bounds across positive, invalid, and oversized inputs', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: MAX_SHELL_TIMEOUT_MS }),
        (validMs) => {
          expect(resolveShellTimeoutMs(validMs)).toEqual({
            ok: true,
            timeoutMs: validMs,
          });
        },
      ),
      FC_OPTS,
    );

    await fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -1_000_000, max: 0 }),
          fc.integer({ min: MAX_SHELL_TIMEOUT_MS + 1, max: 10_000_000 }),
          fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
        ),
        (invalidMs) => {
          expect(resolveShellTimeoutMs(invalidMs).ok).toBe(false);
        },
      ),
      FC_OPTS,
    );
  });
});

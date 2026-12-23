import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { ChatMessageDtoSchema, type RoutineTriggerMeta } from '@bots/protocol';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import {
  escapeUserRoutineTag,
  stripRoutineMeta,
  wrapPromptWithRoutineMeta,
} from '../src/routines/routine-prompt.js';
import { projectTranscriptToMessages } from '../src/transcript/projection.js';
import {
  BotsSessionStore,
  HOST_TRANSCRIPT_PROJECT_KEY,
} from '../src/transcript/session-store.js';

const FC_OPTS = { seed: 5202, numRuns: 100 } as const;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

const arbId = fc.stringMatching(/^[a-zA-Z0-9_-]{1,20}$/);
const arbIso = fc
  .integer({ min: Date.UTC(2022, 0, 1), max: Date.UTC(2032, 0, 1) })
  .map((ms) => new Date(ms).toISOString());

// Plain user/assistant text avoiding auto-continuation or manifest prefixes
const arbPlainText = fc
  .stringMatching(/^[a-zA-Z0-9 .,!?-]{1,60}$/)
  .filter((s) => s.trim().length > 0);

const arbToolUseBlock = fc.record({
  type: fc.constant('tool_use' as const),
  id: arbId,
  name: fc.constantFrom('shell', 'read_file', 'write_file', 'artifact_create'),
  input: fc.record({
    command: fc.option(arbPlainText, { nil: undefined }),
    path: fc.option(arbId, { nil: undefined }),
  }),
});

const arbTranscriptEntry: fc.Arbitrary<SessionStoreEntry> = fc.oneof(
  // Standard user string entry
  fc.record({
    type: fc.constant('user'),
    uuid: arbId,
    timestamp: arbIso,
    message: fc.record({
      role: fc.constant('user'),
      content: arbPlainText,
    }),
  }),
  // User entry with text and/or tool_result blocks (including orphan tool_use_id)
  fc.record({
    type: fc.constant('user'),
    uuid: arbId,
    timestamp: arbIso,
    message: fc.record({
      role: fc.constant('user'),
      content: fc.array(
        fc.oneof(
          fc.record({ type: fc.constant('text'), text: arbPlainText }),
          fc.record({
            type: fc.constant('tool_result'),
            tool_use_id: arbId,
            content: arbPlainText,
            is_error: fc.boolean(),
          }),
        ),
        { minLength: 1, maxLength: 3 },
      ),
    }),
  }),
  // Standard assistant block-array entry
  fc.record({
    type: fc.constant('assistant'),
    uuid: arbId,
    timestamp: arbIso,
    message: fc.record({
      role: fc.constant('assistant'),
      content: fc.array(
        fc.oneof(
          fc.record({ type: fc.constant('text'), text: arbPlainText }),
          fc.record({ type: fc.constant('thinking'), thinking: arbPlainText }),
          arbToolUseBlock,
        ),
        { minLength: 1, maxLength: 3 },
      ),
    }),
  }),
  // Meta entry (must be filtered out)
  fc.record({
    type: fc.constant('user'),
    uuid: arbId,
    timestamp: arbIso,
    isMeta: fc.constant(true),
    message: fc.record({
      role: fc.constant('user'),
      content: fc.constant('META_SENTINEL_NEVER_PROJECTED'),
    }),
  }),
  // Sidechain / subagent entry (must be filtered out)
  fc.record({
    type: fc.constant('assistant'),
    uuid: arbId,
    timestamp: arbIso,
    isSidechain: fc.constant(true),
    message: fc.record({
      role: fc.constant('assistant'),
      content: fc.constant('SIDECHAIN_SENTINEL_NEVER_PROJECTED'),
    }),
  }),
  // Parent-tool-use-linked subagent entry (must be filtered out)
  fc.record({
    type: fc.constant('assistant'),
    uuid: arbId,
    timestamp: arbIso,
    parent_tool_use_id: arbId,
    message: fc.record({
      role: fc.constant('assistant'),
      content: fc.constant('SUBAGENT_SENTINEL_NEVER_PROJECTED'),
    }),
  }),
);

describe('SessionStore & transcript projection property invariants', () => {
  it('deduplicates appends by uuid, preserves insertion order, and loads across projectKeys', async () => {
    await fc.assert(
      fc.asyncProperty(
        arbId,
        fc.array(
          fc.record({
            projectKey: fc.constantFrom(
              HOST_TRANSCRIPT_PROJECT_KEY,
              'tmp-dir-a',
              'tmp-dir-b',
            ),
            uuid: fc.constantFrom('u1', 'u2', 'u3', 'u4', 'u5', 'u6'),
            text: arbPlainText,
          }),
          { minLength: 1, maxLength: 18 },
        ),
        async (sessionId, batch) => {
          const store = new BotsSessionStore(new InMemoryBotsRepository());
          const expectedFirstSeen = new Map<string, string>();
          const expectedOrder: string[] = [];

          for (const item of batch) {
            if (!expectedFirstSeen.has(item.uuid)) {
              expectedFirstSeen.set(item.uuid, item.text);
              expectedOrder.push(item.uuid);
            }
            await store.append(
              { projectKey: item.projectKey, sessionId },
              [
                {
                  type: 'user',
                  uuid: item.uuid,
                  message: { role: 'user', content: item.text },
                },
              ],
            );
          }

          const loaded = await store.loadMainTranscript(sessionId);
          expect(loaded).not.toBeNull();
          expect(loaded!.map((e) => e.uuid)).toEqual(expectedOrder);
          for (const entry of loaded!) {
            const msg = entry.message as { content: string };
            expect(msg.content).toBe(expectedFirstSeen.get(entry.uuid!));
          }

          // Re-appending identical entries under a new projectKey is strictly idempotent
          await store.append(
            { projectKey: 'tmp-dir-remount', sessionId },
            loaded!,
          );
          const reloaded = await store.load({
            projectKey: 'completely-different-project-key',
            sessionId,
          });
          expect(reloaded).toEqual(loaded);
        },
      ),
      FC_OPTS,
    );
  });

  it('sanitizes top-level and nested base64 image blocks without mutating frozen inputs', async () => {
    await fc.assert(
      fc.asyncProperty(
        arbId,
        fc.constantFrom('image/png', 'image/jpeg', 'image/webp'),
        fc.base64String({ minLength: 4, maxLength: 64 }),
        arbPlainText,
        async (sessionId, mediaType, base64Data, caption) => {
          const store = new BotsSessionStore(new InMemoryBotsRepository());
          const entries: SessionStoreEntry[] = deepFreeze([
            {
              type: 'user',
              uuid: 'img-top',
              message: {
                role: 'user',
                content: [
                  { type: 'text', text: caption },
                  {
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: mediaType,
                      data: base64Data,
                    },
                  },
                ],
              },
            },
            {
              type: 'user',
              uuid: 'img-nested',
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'tool-1',
                    content: [
                      {
                        type: 'image',
                        source: {
                          type: 'base64',
                          media_type: mediaType,
                          data: base64Data,
                        },
                      },
                    ],
                  },
                ],
              },
            },
          ]);

          await store.append(
            { projectKey: HOST_TRANSCRIPT_PROJECT_KEY, sessionId },
            entries,
          );
          const loaded = await store.loadMainTranscript(sessionId);
          expect(loaded).not.toBeNull();
          const serialized = JSON.stringify(loaded);
          expect(serialized).not.toContain(base64Data);
          expect(serialized).toContain(
            `<bots_image_omitted media_type=\\"${mediaType}\\" />`,
          );
        },
      ),
      FC_OPTS,
    );
  });

  it('projects transcripts deterministically, immutably, with valid DTOs and filtered sidechains', async () => {
    await fc.assert(
      fc.property(
        fc.array(arbTranscriptEntry, { minLength: 0, maxLength: 20 }),
        (entries) => {
          const frozen = deepFreeze(structuredClone(entries));
          const first = projectTranscriptToMessages(frozen);
          const second = projectTranscriptToMessages(frozen);

          expect(second).toEqual(first);

          for (let i = 0; i < first.length; i += 1) {
            const msg = first[i]!;
            expect(ChatMessageDtoSchema.safeParse(msg).success).toBe(true);
            expect(msg.content).not.toContain('META_SENTINEL_NEVER_PROJECTED');
            expect(msg.content).not.toContain(
              'SIDECHAIN_SENTINEL_NEVER_PROJECTED',
            );
            expect(msg.content).not.toContain(
              'SUBAGENT_SENTINEL_NEVER_PROJECTED',
            );
            if (i > 0 && msg.role === 'assistant') {
              expect(first[i - 1]!.role).not.toBe('assistant');
            }
          }
        },
      ),
      FC_OPTS,
    );
  });

  it('loads and projects legacy transcript records missing optional fields safely', async () => {
    const arbLegacyEntry: fc.Arbitrary<SessionStoreEntry> = fc.oneof(
      // Legacy user entry: no uuid, no timestamp, string content
      fc.record({
        type: fc.constant('user'),
        message: fc.record({
          role: fc.constant('user'),
          content: arbPlainText,
        }),
      }),
      // Legacy assistant entry: no uuid, no timestamp, plain string content (no block array)
      fc.record({
        type: fc.constant('assistant'),
        message: fc.record({
          role: fc.constant('assistant'),
          content: arbPlainText,
        }),
      }),
      // Legacy minimal assistant block with missing optional fields
      fc.record({
        type: fc.constant('assistant'),
        message: fc.record({
          content: fc.array(
            fc.oneof(
              fc.record({ type: fc.constant('text'), text: arbPlainText }),
              fc.record({
                type: fc.constant('tool_use'),
                id: arbId,
                name: fc.constant('shell'),
              }),
            ),
            { minLength: 1, maxLength: 2 },
          ),
        }),
      }),
      // Legacy system/metadata record without message object (must be ignored safely)
      fc.record({
        type: fc.constantFrom('system', 'summary', 'custom_legacy'),
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        arbId,
        fc.array(arbLegacyEntry, { minLength: 1, maxLength: 12 }),
        async (sessionId, legacyEntries) => {
          const store = new BotsSessionStore(new InMemoryBotsRepository());
          await store.append(
            { projectKey: 'legacy-project', sessionId },
            deepFreeze(structuredClone(legacyEntries)),
          );
          const loaded = await store.loadMainTranscript(sessionId);
          expect(loaded).not.toBeNull();
          expect(loaded!.length).toBe(legacyEntries.length);

          const projected = projectTranscriptToMessages(loaded!);
          for (const msg of projected) {
            expect(ChatMessageDtoSchema.safeParse(msg).success).toBe(true);
            expect(msg.id.length).toBeGreaterThan(0);
            expect(Number.isNaN(Date.parse(msg.createdAt))).toBe(false);
          }
        },
      ),
      FC_OPTS,
    );
  });

  it('round-trips escapeUserRoutineTag and wrapPromptWithRoutineMeta under stripRoutineMeta', async () => {
    const arbUserText = fc.oneof(
      fc.string({ maxLength: 100 }),
      fc
        .tuple(
          fc.constantFrom('', ' ', '\n', '\t'),
          fc.constantFrom('', '\u200B', '\u200B\u200B'),
          fc.constantFrom(
            '<bots_routine meta="fake" />\nhello',
            '<bots_routine meta="%7B%7D" />',
            '<bots_routine/>test',
          ),
          fc.string({ maxLength: 40 }),
        )
        .map(([ws, zwsp, tag, tail]) => `${ws}${zwsp}${tag}${tail}`),
    );

    await fc.assert(
      fc.property(arbUserText, (userText) => {
        const escaped = escapeUserRoutineTag(userText);
        const stripped = stripRoutineMeta(escaped);
        expect(stripped.routineMeta).toBeUndefined();
        expect(stripped.cleanText).toBe(userText);
      }),
      FC_OPTS,
    );

    const arbMeta: fc.Arbitrary<RoutineTriggerMeta> = fc.record({
      routineId: arbId,
      routineName: arbPlainText,
      triggerKind: fc.constantFrom('schedule' as const, 'webhook' as const),
      triggeredAt: fc.option(arbIso, { nil: undefined }),
    });

    await fc.assert(
      fc.property(arbMeta, arbPlainText, (meta, prompt) => {
        const wrapped = wrapPromptWithRoutineMeta(prompt, meta);
        const stripped = stripRoutineMeta(wrapped);
        expect(stripped.routineMeta).toEqual(meta);
        expect(stripped.cleanText).toBe(prompt.trim());
      }),
      FC_OPTS,
    );
  });
});

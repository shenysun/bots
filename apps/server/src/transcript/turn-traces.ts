import {
  ExecutionTargetRefSchema,
  type ToolCallProjection,
  type TurnRunTrace,
} from '@bots/protocol';
import { z } from 'zod';
import type { BotsRepository } from '../repositories/types.js';

export const TURN_TRACES_PROJECT_KEY = 'bots-run-trace';
export const TURN_TRACES_SUBPATH = 'turn-traces';

export const TurnTraceToolEntrySchema = z.object({
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  executionTarget: ExecutionTargetRefSchema.optional(),
});

export type TurnTraceToolEntry = z.infer<typeof TurnTraceToolEntrySchema>;

export const TurnTraceRecordSchema = z.object({
  runId: z.string().min(1),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  tools: z.record(z.string(), TurnTraceToolEntrySchema),
});

export type TurnTraceRecord = z.infer<typeof TurnTraceRecordSchema>;

/** Builds a persisted sidecar `TurnTraceRecord` from settled tool projections. */
export function buildTurnTraceRecord(
  runId: string,
  toolCalls: readonly ToolCallProjection[],
  runTrace: TurnRunTrace | undefined,
): TurnTraceRecord {
  const tools: Record<string, TurnTraceToolEntry> = {};
  for (const tc of toolCalls) {
    tools[tc.id] = {
      ...(tc.startedAt !== undefined ? { startedAt: tc.startedAt } : {}),
      ...(tc.completedAt !== undefined ? { completedAt: tc.completedAt } : {}),
      ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}),
      ...(tc.executionTarget
        ? { executionTarget: { ...tc.executionTarget } }
        : {}),
    };
  }
  return {
    runId,
    ...(runTrace?.startedAt !== undefined
      ? { startedAt: runTrace.startedAt }
      : {}),
    ...(runTrace?.completedAt !== undefined
      ? { completedAt: runTrace.completedAt }
      : {}),
    ...(runTrace?.durationMs !== undefined
      ? { durationMs: runTrace.durationMs }
      : {}),
    tools,
  };
}

/**
 * Appends a single turn's Run Trace sidecar record under the isolated
 * `(sessionId = botId, subpath = 'turn-traces', entryKey = record.runId)`
 * namespace (ADR-0019).
 */
export async function appendTurnTrace(
  repository: BotsRepository,
  botId: string,
  record: TurnTraceRecord,
): Promise<void> {
  await repository.appendTranscriptEntries({
    projectKey: TURN_TRACES_PROJECT_KEY,
    sessionId: botId,
    subpath: TURN_TRACES_SUBPATH,
    entries: [
      {
        entryType: 'turn_trace',
        entryKey: record.runId,
        entryJson: JSON.stringify(record),
      },
    ],
  });
}

/**
 * Loads all persisted turn trace tool entries for a 1v1 Thread keyed by
 * `toolCallId`, safely skipping malformed JSON or schema-invalid rows.
 */
export async function loadTurnTracesByToolCallId(
  repository: BotsRepository,
  botId: string,
): Promise<Map<string, TurnTraceToolEntry>> {
  const rawLines = await repository.loadTranscriptEntries({
    sessionId: botId,
    subpath: TURN_TRACES_SUBPATH,
  });
  const byToolCallId = new Map<string, TurnTraceToolEntry>();
  if (!rawLines || rawLines.length === 0) {
    return byToolCallId;
  }
  for (const line of rawLines) {
    try {
      const parsed = TurnTraceRecordSchema.safeParse(JSON.parse(line));
      if (!parsed.success) {
        continue;
      }
      for (const [toolCallId, entry] of Object.entries(parsed.data.tools)) {
        byToolCallId.set(toolCallId, {
          ...entry,
          ...(entry.executionTarget
            ? { executionTarget: { ...entry.executionTarget } }
            : {}),
        });
      }
    } catch {
      // Skip malformed entry rather than breaking transcript projection.
    }
  }
  return byToolCallId;
}

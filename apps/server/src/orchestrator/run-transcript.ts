import { randomUUID } from 'node:crypto';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type { ToolCallProjection } from '@bots/protocol';
import type { BotsRepository } from '../repositories/types.js';
import {
  HOST_TRANSCRIPT_PROJECT_KEY,
  type BotsSessionStore,
} from '../transcript/session-store.js';
import type { ActiveRun, OpenedRun, RunProjection } from './run-state.js';
import type { SessionLeaseManager } from './session-leases.js';

/** `tool_result` content written for a tool call interrupted by a stop. */
export const STOPPED_BY_USER_RESULT = '[Stopped by user]';

interface TurnSummary {
  readonly hasUserPrompt: boolean;
  readonly hasAssistantEntry: boolean;
  readonly firstAssistantUuid?: string;
  readonly assistantText: string;
  readonly toolUseIds: ReadonlySet<string>;
  readonly toolResultIds: ReadonlySet<string>;
}

/** What is at hand to close a turn that was interrupted. */
interface InterruptedTurnInput {
  /** The prompt the interrupted run was answering. */
  readonly content: string;
  /** Optional message id for the user prompt entry if the SDK has not persisted it yet. */
  readonly userMessageId?: string;
  /** Optional deterministic UUID for an assistant entry when none was persisted (e.g. zero-tool budget stop). */
  readonly forceAssistantEntryId?: string;
  /** The Session's transcript, as the session store holds it. */
  readonly transcript: readonly SessionStoreEntry[];
  /** Transcript length when the run opened: the turn's entries follow. */
  readonly baselineEntryCount: number;
  /** What the run had generated when it was interrupted. */
  readonly projection: RunProjection;
  readonly now?: Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function blocksOf(entry: SessionStoreEntry): readonly unknown[] {
  const message = entry.message;
  return isRecord(message) && Array.isArray(message.content)
    ? message.content
    : [];
}

/**
 * A `user` entry carrying the prompt itself, as opposed to one carrying tool
 * results.
 */
function isUserPrompt(entry: SessionStoreEntry): boolean {
  if (entry.type !== 'user' || !isRecord(entry.message)) {
    return false;
  }
  const { content } = entry.message;
  if (typeof content === 'string') {
    return content.length > 0;
  }
  return (
    Array.isArray(content) &&
    content.some(
      (block) =>
        isRecord(block) &&
        (block.type === 'text' ||
          block.type === 'image' ||
          block.type === 'document'),
    )
  );
}

/** The id of the call a `tool_result` block answers, if it names one. */
function toolResultIdOf(block: Record<string, unknown>): string | null {
  return block.type === 'tool_result' && typeof block.tool_use_id === 'string'
    ? block.tool_use_id
    : null;
}

function isSubagentEntry(entry: SessionStoreEntry): boolean {
  const record = entry as Record<string, unknown>;
  return (
    record.isSidechain === true ||
    (record.parent_tool_use_id !== undefined &&
      record.parent_tool_use_id !== null)
  );
}

function summarizeTurn(entries: readonly SessionStoreEntry[]): TurnSummary {
  let hasUserPrompt = false;
  let hasAssistantEntry = false;
  let firstAssistantUuid: string | undefined;
  const assistantText: string[] = [];
  const toolUseIds = new Set<string>();
  const toolResultIds = new Set<string>();

  for (const entry of entries) {
    if (entry.isMeta === true || isSubagentEntry(entry)) {
      continue;
    }
    hasUserPrompt ||= entry.type === 'user' && isUserPrompt(entry);
    if (entry.type === 'assistant') {
      hasAssistantEntry = true;
      if (
        firstAssistantUuid === undefined &&
        typeof entry.uuid === 'string' &&
        entry.uuid.length > 0
      ) {
        firstAssistantUuid = entry.uuid;
      }
    }
    for (const block of blocksOf(entry)) {
      if (!isRecord(block)) {
        continue;
      }
      const id =
        block.type === 'tool_use' && typeof block.id === 'string'
          ? block.id
          : toolResultIdOf(block);
      if (entry.type === 'assistant' && block.type === 'tool_use' && id) {
        toolUseIds.add(id);
      }
      if (entry.type === 'user' && block.type === 'tool_result' && id) {
        toolResultIds.add(id);
      }
      const text =
        entry.type === 'assistant' && block.type === 'text' ? block.text : null;
      if (typeof text === 'string') {
        assistantText.push(text);
      }
    }
  }

  return {
    hasUserPrompt,
    hasAssistantEntry,
    ...(firstAssistantUuid !== undefined ? { firstAssistantUuid } : {}),
    assistantText: assistantText.join(''),
    toolUseIds,
    toolResultIds,
  };
}

/**
 * The part of `generated` that lies beyond what has been persisted; empty if
 * the two disagree.
 */
function missingTextSuffix(persisted: string, generated: string): string {
  return generated.startsWith(persisted)
    ? generated.slice(persisted.length)
    : '';
}

function toEntry(
  type: 'user' | 'assistant',
  uuid: string,
  timestamp: string,
  parentUuid: string | undefined,
  message: unknown,
): SessionStoreEntry {
  return {
    type,
    uuid,
    timestamp,
    ...(parentUuid !== undefined ? { parentUuid } : {}),
    message,
  };
}

function toToolUseBlock(toolCall: ToolCallProjection): unknown {
  return {
    type: 'tool_use',
    id: toolCall.id,
    name: toolCall.name,
    input: toolCall.input ?? {},
  };
}

function toToolResultBlock(toolCall: ToolCallProjection): unknown {
  const settled =
    toolCall.status === 'completed' ||
    (toolCall.status === 'error' &&
      (toolCall.output !== undefined || toolCall.isError === true));
  return settled
    ? {
        type: 'tool_result',
        tool_use_id: toolCall.id,
        content: toolCall.output ?? '',
        is_error: toolCall.isError === true,
      }
    : {
        type: 'tool_result',
        tool_use_id: toolCall.id,
        content: STOPPED_BY_USER_RESULT,
        is_error: true,
      };
}

function isSyntheticBudgetApprovalToolCall(
  toolCall: ToolCallProjection,
  persistedToolUseIds: ReadonlySet<string>,
): boolean {
  return (
    toolCall.name === 'run_budget' &&
    toolCall.approval?.category === 'run_budget' &&
    !persistedToolUseIds.has(toolCall.id)
  );
}

/**
 * What the run generated that the transcript does not hold: reply text beyond
 * what was persisted, and tool calls never written. It carries no thinking: a
 * partial thinking block lacks the signature the API requires on its way back.
 */
function unpersistedAssistantContent(
  turn: TurnSummary,
  projection: RunProjection,
): readonly unknown[] {
  const missingText = missingTextSuffix(turn.assistantText, projection.content);
  const unwrittenToolUses = projection.toolCalls
    .filter(
      (toolCall) =>
        !isSyntheticBudgetApprovalToolCall(toolCall, turn.toolUseIds) &&
        !turn.toolUseIds.has(toolCall.id) &&
        !turn.toolResultIds.has(toolCall.id),
    )
    .map(toToolUseBlock);
  return [
    ...(missingText.length > 0 ? [{ type: 'text', text: missingText }] : []),
    ...unwrittenToolUses,
  ];
}

/**
 * Transcript entries that close a turn interrupted after `baselineEntryCount`
 * entries, so that what the run had generated survives a reload and the SDK can
 * resume the session without an unanswered prompt or an orphaned tool call.
 */
export function buildInterruptedTurnEntries(
  input: InterruptedTurnInput,
): SessionStoreEntry[] {
  const timestamp = (input.now ?? new Date()).toISOString();
  const { transcript, projection } = input;
  const turn = summarizeTurn(transcript.slice(input.baselineEntryCount));
  let parentUuid = transcript[transcript.length - 1]?.uuid;

  const entries: SessionStoreEntry[] = [];
  if (!turn.hasUserPrompt) {
    const userUuid = input.userMessageId ?? randomUUID();
    entries.push(
      toEntry('user', userUuid, timestamp, parentUuid, {
        role: 'user',
        content: input.content,
      }),
    );
    parentUuid = userUuid;
  }

  const realProjectionToolCalls = projection.toolCalls.filter(
    (toolCall) => !isSyntheticBudgetApprovalToolCall(toolCall, turn.toolUseIds),
  );
  const orphanToolCalls = realProjectionToolCalls.filter(
    (toolCall) => !turn.toolResultIds.has(toolCall.id),
  );
  const coveredOrphanIds = new Set(orphanToolCalls.map((tc) => tc.id));
  const transcriptOnlyOrphanIds = [...turn.toolUseIds].filter(
    (id) => !turn.toolResultIds.has(id) && !coveredOrphanIds.has(id),
  );

  const assistantContent = unpersistedAssistantContent(turn, projection);
  if (assistantContent.length > 0) {
    const uuid =
      !turn.hasAssistantEntry && input.forceAssistantEntryId
        ? input.forceAssistantEntryId
        : randomUUID();
    entries.push(
      toEntry('assistant', uuid, timestamp, parentUuid, {
        role: 'assistant',
        content: assistantContent,
      }),
    );
    parentUuid = uuid;
  } else if (!turn.hasAssistantEntry && input.forceAssistantEntryId) {
    entries.push(
      toEntry('assistant', input.forceAssistantEntryId, timestamp, parentUuid, {
        role: 'assistant',
        content: [],
      }),
    );
    parentUuid = input.forceAssistantEntryId;
  }

  const orphanResultBlocks: unknown[] = [
    ...orphanToolCalls.map(toToolResultBlock),
    ...transcriptOnlyOrphanIds.map((id) => ({
      type: 'tool_result',
      tool_use_id: id,
      content: STOPPED_BY_USER_RESULT,
      is_error: true,
    })),
  ];
  if (orphanResultBlocks.length > 0) {
    entries.push(
      toEntry('user', randomUUID(), timestamp, parentUuid, {
        role: 'user',
        content: orphanResultBlocks,
      }),
    );
  }
  return entries;
}

export interface InterruptedTurnDeps {
  readonly repository: BotsRepository;
  readonly sessionStore: BotsSessionStore;
  readonly leases: SessionLeaseManager;
}

export interface PersistInterruptedTurnOptions {
  readonly forceAssistantEntryId?: string;
}

/**
 * Writes what a stopped run generated into the Session's transcript, so that it
 * survives a reload and the SDK can resume the session without a dangling turn.
 * Returns the first assistant entry UUID for this turn (matching projection),
 * if one existed or was appended.
 */
export async function persistInterruptedTurn(
  run: OpenedRun,
  botSessionId: string | null,
  deps: InterruptedTurnDeps,
  options?: PersistInterruptedTurnOptions,
): Promise<string | undefined> {
  // Entries the SDK had queued when the stop landed are written by that flush.
  await deps.sessionStore.settle();
  const sdkSessionId =
    botSessionId ??
    run.sdkSessionId ??
    (await allocateSdkSession(run, deps));
  if (!sdkSessionId) {
    return undefined;
  }
  deps.leases.bindSession(run.sessionId, sdkSessionId);
  const transcript = (await deps.sessionStore.loadMainTranscript(sdkSessionId)) ?? [];
  const turnBefore = summarizeTurn(transcript.slice(run.baselineEntryCount));
  const entries = buildInterruptedTurnEntries({
    content: run.prompt,
    userMessageId: run.userMessage.id,
    ...(options?.forceAssistantEntryId
      ? { forceAssistantEntryId: options.forceAssistantEntryId }
      : {}),
    transcript,
    baselineEntryCount: run.baselineEntryCount,
    projection: run.projection,
  });
  await deps.sessionStore.append(
    { projectKey: HOST_TRANSCRIPT_PROJECT_KEY, sessionId: sdkSessionId },
    entries,
  );
  if (turnBefore.firstAssistantUuid) {
    return turnBefore.firstAssistantUuid;
  }
  const appendedAssistant = entries.find((entry) => entry.type === 'assistant');
  return typeof appendedAssistant?.uuid === 'string'
    ? appendedAssistant.uuid
    : undefined;
}

/**
 * Binds a session to a Bot that has none yet; `null` once the Bot is gone.
 */
async function allocateSdkSession(
  run: ActiveRun,
  deps: InterruptedTurnDeps,
): Promise<string | null> {
  const sdkSessionId = randomUUID();
  const updated = await deps.repository.updateBotSdkSessionId(
    run.botId,
    run.userId,
    sdkSessionId,
  );
  return updated ? sdkSessionId : null;
}

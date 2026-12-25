import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type {
  AttachmentDto,
  ChatMessageDto,
  ToolCallProjection,
} from '@bots/protocol';
import { stripAttachmentManifest } from '../attachments/multimodal-prompt.js';
import { isAutoContinuationPrompt } from '../orchestrator/auto-continuation.js';
import { STOPPED_BY_USER_RESULT } from '../orchestrator/run-transcript.js';
import { stripRoutineMeta } from '../routines/routine-prompt.js';
import { buildTurnRunTrace, computeDurationMs } from './tool-target.js';
import type { TurnTraceToolEntry } from './turn-traces.js';

export interface ProjectTranscriptOptions {
  readonly attachmentsById?: ReadonlyMap<string, AttachmentDto>;
  readonly attachmentsByMessageId?: ReadonlyMap<
    string,
    readonly AttachmentDto[]
  >;
  readonly turnTracesByToolCallId?: ReadonlyMap<string, TurnTraceToolEntry>;
}

interface ContentBlockLike {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  tool_use_id?: unknown;
  content?: unknown;
  is_error?: unknown;
}

interface MessagePayloadLike {
  role?: unknown;
  content?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function summarizeToolCall(name: string, input: unknown): string {
  if (isRecord(input)) {
    for (const key of ['query', 'url', 'path', 'file_path', 'command', 'title', 'skill']) {
      const val = input[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        const trimmed = val.trim();
        const preview =
          trimmed.length > 48 ? `${trimmed.slice(0, 48)}…` : trimmed;
        return `${name}: ${preview}`;
      }
    }
  }
  return name;
}

function extractToolResultText(content: unknown): unknown {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const texts = content
      .filter((item): item is ContentBlockLike => isRecord(item))
      .filter((item) => item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text as string);
    if (texts.length > 0) {
      return texts.join('\n');
    }
  }
  return content;
}

function resolveEntryTimestamp(entry: SessionStoreEntry, index: number): string {
  if (typeof entry.timestamp === 'string' && entry.timestamp.length > 0) {
    return entry.timestamp;
  }
  return new Date(index * 1000).toISOString();
}

function parseRealTimestamp(entry: SessionStoreEntry): string | undefined {
  if (typeof entry.timestamp !== 'string' || entry.timestamp.length === 0) {
    return undefined;
  }
  return Number.isNaN(Date.parse(entry.timestamp)) ? undefined : entry.timestamp;
}

function overlayToolTrace(
  toolCall: ToolCallProjection,
  trace: TurnTraceToolEntry | undefined,
): ToolCallProjection {
  const startedAt = trace?.startedAt ?? toolCall.startedAt;
  const completedAt = trace?.completedAt ?? toolCall.completedAt;
  const durationMs =
    trace?.durationMs ??
    computeDurationMs(startedAt, completedAt) ??
    toolCall.durationMs;
  const target = trace?.executionTarget ?? toolCall.executionTarget;
  return {
    ...toolCall,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(target ? { executionTarget: { ...target } } : {}),
  };
}

function resolveEntryId(entry: SessionStoreEntry, index: number): string {
  if (typeof entry.uuid === 'string' && entry.uuid.length > 0) {
    return entry.uuid;
  }
  return `entry-${index}`;
}

function isSubagentTranscriptEntry(entry: SessionStoreEntry): boolean {
  const record = entry as Record<string, unknown>;
  if (record.isSidechain === true) {
    return true;
  }
  return (
    record.parent_tool_use_id !== undefined &&
    record.parent_tool_use_id !== null
  );
}

function resolveProjectedAttachments(
  entryId: string,
  attachmentIds: readonly string[],
  options?: ProjectTranscriptOptions,
): AttachmentDto[] {
  if (attachmentIds.length > 0 && options?.attachmentsById) {
    const resolved: AttachmentDto[] = [];
    for (const id of attachmentIds) {
      const dto = options.attachmentsById.get(id);
      if (dto) {
        resolved.push(dto);
      }
    }
    if (resolved.length > 0) {
      return resolved;
    }
  }
  const byMsg = options?.attachmentsByMessageId?.get(entryId);
  return byMsg ? [...byMsg] : [];
}

/**
 * Projects raw SDK `SessionStoreEntry[]` transcript lines into UI-ready
 * `ChatMessageDto[]` without maintaining a redundant message body table.
 */
export function projectTranscriptToMessages(
  entries: SessionStoreEntry[],
  options?: ProjectTranscriptOptions,
): ChatMessageDto[] {
  const messages: ChatMessageDto[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.isMeta === true || isSubagentTranscriptEntry(entry)) {
      continue;
    }

    const rawMessage = isRecord(entry.message)
      ? (entry.message as MessagePayloadLike)
      : null;
    if (!rawMessage) {
      continue;
    }

    if (entry.type === 'user') {
      const content = rawMessage.content;
      const entryId = resolveEntryId(entry, i);
      if (typeof content === 'string') {
        if (isAutoContinuationPrompt(content)) {
          continue;
        }
        const { cleanText: withoutRoutine, routineMeta } =
          stripRoutineMeta(content);
        const { cleanText, attachmentIds } =
          stripAttachmentManifest(withoutRoutine);
        const attachments = resolveProjectedAttachments(
          entryId,
          attachmentIds,
          options,
        );
        if (cleanText.length > 0 || attachments.length > 0) {
          messages.push({
            id: entryId,
            role: 'user',
            content: cleanText,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(routineMeta ? { routineMeta } : {}),
            createdAt: resolveEntryTimestamp(entry, i),
          });
        }
        continue;
      }

      if (Array.isArray(content)) {
        const completedAt = parseRealTimestamp(entry);
        const textParts: string[] = [];
        for (const rawBlock of content) {
          if (!isRecord(rawBlock)) continue;
          const block = rawBlock as ContentBlockLike;

          if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text);
          } else if (
            block.type === 'tool_result' &&
            typeof block.tool_use_id === 'string'
          ) {
            const targetId = block.tool_use_id;
            const isError = block.is_error === true;
            const output = extractToolResultText(block.content);
            const isCancelled = isError && output === STOPPED_BY_USER_RESULT;
            const status: ToolCallProjection['status'] = isCancelled
              ? 'cancelled'
              : isError
                ? 'error'
                : 'completed';
            // Attach tool result to the matching toolCall in the most recent assistant message
            for (let mIdx = messages.length - 1; mIdx >= 0; mIdx -= 1) {
              const candidate = messages[mIdx];
              if (
                candidate &&
                candidate.role === 'assistant' &&
                candidate.toolCalls
              ) {
                const toolIndex = candidate.toolCalls.findIndex(
                  (tc) => tc.id === targetId,
                );
                if (toolIndex !== -1) {
                  const existingTool = candidate.toolCalls[toolIndex]!;
                  const durationMs = computeDurationMs(
                    existingTool.startedAt,
                    completedAt,
                  );
                  const updatedToolCalls = candidate.toolCalls.map((tc, idx) =>
                    idx === toolIndex
                      ? {
                          ...existingTool,
                          status,
                          output,
                          isError,
                          ...(completedAt !== undefined ? { completedAt } : {}),
                          ...(durationMs !== undefined ? { durationMs } : {}),
                        }
                      : tc,
                  );
                  messages[mIdx] = {
                    ...candidate,
                    toolCalls: updatedToolCalls,
                  };
                  break;
                }
              }
            }
          }
        }

        const { cleanText: withoutRoutine, routineMeta } = stripRoutineMeta(
          textParts.join('\n'),
        );
        const { cleanText, attachmentIds } =
          stripAttachmentManifest(withoutRoutine);
        const attachments = resolveProjectedAttachments(
          entryId,
          attachmentIds,
          options,
        );
        if (cleanText.length > 0 || attachments.length > 0) {
          messages.push({
            id: entryId,
            role: 'user',
            content: cleanText,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(routineMeta ? { routineMeta } : {}),
            createdAt: resolveEntryTimestamp(entry, i),
          });
        }
      }
      continue;
    }

    if (entry.type === 'assistant') {
      const content = rawMessage.content;
      const startedAt = parseRealTimestamp(entry);
      let text = '';
      let thinking = '';
      const toolCalls: ToolCallProjection[] = [];

      if (typeof content === 'string') {
        text = content;
      } else if (Array.isArray(content)) {
        for (const rawBlock of content) {
          if (!isRecord(rawBlock)) continue;
          const block = rawBlock as ContentBlockLike;
          if (block.type === 'text' && typeof block.text === 'string') {
            text += block.text;
          } else if (
            block.type === 'thinking' &&
            typeof block.thinking === 'string'
          ) {
            thinking += block.thinking;
          } else if (
            block.type === 'tool_use' &&
            typeof block.id === 'string' &&
            typeof block.name === 'string'
          ) {
            toolCalls.push({
              id: block.id,
              name: block.name,
              status: 'running',
              summary: summarizeToolCall(block.name, block.input),
              ...(block.input !== undefined ? { input: block.input } : {}),
              ...(startedAt !== undefined ? { startedAt } : {}),
            });
          }
        }
      }

      const lastMsg = messages[messages.length - 1];
      if (lastMsg && lastMsg.role === 'assistant') {
        // Merge consecutive assistant entries within the same turn (e.g. tool_use -> tool_result -> final text)
        const mergedThinking = [lastMsg.thinking, thinking]
          .filter((s): s is string => typeof s === 'string' && s.length > 0)
          .join('\n');
        const mergedContent = [lastMsg.content, text]
          .filter((s) => s.length > 0)
          .join(lastMsg.content && text ? '\n\n' : '');
        const mergedTools = [
          ...(lastMsg.toolCalls ?? []),
          ...toolCalls,
        ];
        messages[messages.length - 1] = {
          ...lastMsg,
          content: mergedContent,
          ...(mergedThinking.length > 0 ? { thinking: mergedThinking } : {}),
          ...(mergedTools.length > 0 ? { toolCalls: mergedTools } : {}),
        };
      } else {
        messages.push({
          id: resolveEntryId(entry, i),
          role: 'assistant',
          content: text,
          ...(thinking.length > 0 ? { thinking } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          createdAt: resolveEntryTimestamp(entry, i),
        });
      }
    }
  }

  return messages.map((msg) => {
    if (
      msg.role !== 'assistant' ||
      !msg.toolCalls ||
      msg.toolCalls.length === 0
    ) {
      return msg;
    }
    const toolCalls = msg.toolCalls.map((tc) =>
      overlayToolTrace(tc, options?.turnTracesByToolCallId?.get(tc.id)),
    );
    const runTrace = buildTurnRunTrace(toolCalls);
    return {
      ...msg,
      toolCalls,
      ...(runTrace ? { runTrace } : {}),
    };
  });
}

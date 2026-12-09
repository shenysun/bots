import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type { ChatMessageDto, ToolCallProjection } from '@bots/protocol';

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
    for (const key of ['query', 'url', 'path', 'file_path', 'command', 'title']) {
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

/**
 * Projects raw SDK `SessionStoreEntry[]` transcript lines into UI-ready
 * `ChatMessageDto[]` without maintaining a redundant message body table.
 */
export function projectTranscriptToMessages(
  entries: SessionStoreEntry[],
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
      if (typeof content === 'string') {
        messages.push({
          id: resolveEntryId(entry, i),
          role: 'user',
          content,
          createdAt: resolveEntryTimestamp(entry, i),
        });
        continue;
      }

      if (Array.isArray(content)) {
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
                  const updatedToolCalls = candidate.toolCalls.map((tc, idx) =>
                    idx === toolIndex
                      ? {
                          ...existingTool,
                          status: (isError ? 'error' : 'completed') as
                            | 'error'
                            | 'completed',
                          output,
                          isError,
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

        const joined = textParts.join('\n').trim();
        if (joined.length > 0) {
          messages.push({
            id: resolveEntryId(entry, i),
            role: 'user',
            content: joined,
            createdAt: resolveEntryTimestamp(entry, i),
          });
        }
      }
      continue;
    }

    if (entry.type === 'assistant') {
      const content = rawMessage.content;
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

  return messages;
}

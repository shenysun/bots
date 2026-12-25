import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type { AttachmentDto, ChatMessageDto } from '@bots/protocol';
import { stripAttachmentManifest } from '../attachments/multimodal-prompt.js';
import {
  toAttachmentDto,
  type AttachmentRecord,
} from '../repositories/attachment-types.js';
import type { BotsRepository } from '../repositories/types.js';
import { projectTranscriptToMessages } from '../transcript/projection.js';
import type { BotsSessionStore } from '../transcript/session-store.js';
import { loadTurnTracesByToolCallId } from '../transcript/turn-traces.js';
import { loadGroupMessages } from './group-history.js';
import type { RunEventLog } from './run-buffer.js';
import { isOpenedRun, type ActiveRun } from './run-state.js';
import type { SessionScope } from './session-scope.js';

export interface SettledMessageReader {
  readonly repository: BotsRepository;
  readonly sessionStore: BotsSessionStore;
  readonly runLog: RunEventLog;
  readonly activeRunOf: (
    sessionId: string,
  ) => { readonly run: ActiveRun; readonly groupBaselineCount?: number } | undefined;
}

function indexAttachments(records: readonly AttachmentRecord[]): {
  attachmentsById: Map<string, AttachmentDto>;
  attachmentsByMessageId: Map<string, AttachmentDto[]>;
} {
  const attachmentsById = new Map<string, AttachmentDto>();
  const attachmentsByMessageId = new Map<string, AttachmentDto[]>();
  for (const rec of records) {
    const dto = toAttachmentDto(rec);
    attachmentsById.set(rec.id, dto);
    if (rec.messageId) {
      const list = attachmentsByMessageId.get(rec.messageId) ?? [];
      list.push(dto);
      attachmentsByMessageId.set(rec.messageId, list);
    }
  }
  return { attachmentsById, attachmentsByMessageId };
}

function hasToolUseBlock(entries: readonly SessionStoreEntry[] | null): boolean {
  if (!entries) {
    return false;
  }
  for (const entry of entries) {
    if (entry.type !== 'assistant' || entry.isMeta === true) {
      continue;
    }
    const msg = entry.message;
    if (typeof msg !== 'object' || msg === null) {
      continue;
    }
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const block of content) {
      if (
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'tool_use'
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Reads a Session's settled messages (excluding any currently running turn)
 * and delivers them in the same synchronous step as the run-log check.
 */
export async function deliverSettledSessionMessages(
  reader: SettledMessageReader,
  sessionId: string,
  scope: SessionScope,
  deliver: (messages: ChatMessageDto[]) => void,
): Promise<void> {
  if (scope.kind === 'group') {
    for (;;) {
      const runs = reader.runLog.get(sessionId)?.latest;
      const [messages, attachmentRecords] = await Promise.all([
        loadGroupMessages(reader.repository, sessionId),
        reader.repository.listAttachmentsByScope('group', sessionId),
      ]);
      if (reader.runLog.get(sessionId)?.latest !== runs) {
        continue;
      }
      const { attachmentsByMessageId } = indexAttachments(attachmentRecords);
      const hydrated = messages.map((msg) => {
        const cleanContent = stripAttachmentManifest(msg.content).cleanText;
        const bound = attachmentsByMessageId.get(msg.id);
        const { attachments: _stale, ...rest } = msg;
        return {
          ...rest,
          content: cleanContent,
          ...(bound && bound.length > 0 ? { attachments: bound } : {}),
        };
      });
      const tracked = reader.activeRunOf(sessionId);
      deliver(
        tracked?.groupBaselineCount !== undefined
          ? hydrated.slice(0, tracked.groupBaselineCount)
          : hydrated,
      );
      return;
    }
  }

  const sdkSessionId = scope.botRecord.sdkSessionId;
  if (sdkSessionId === null) {
    deliver([]);
    return;
  }
  for (;;) {
    const runs = reader.runLog.get(sessionId)?.latest;
    const [entries, attachmentRecords] = await Promise.all([
      reader.sessionStore.loadMainTranscript(sdkSessionId),
      reader.repository.listAttachmentsByScope('thread', sessionId),
    ]);
    const turnTracesByToolCallId = hasToolUseBlock(entries)
      ? await loadTurnTracesByToolCallId(reader.repository, sessionId)
      : undefined;
    if (reader.runLog.get(sessionId)?.latest !== runs) {
      continue;
    }
    const run = reader.activeRunOf(sessionId)?.run;
    const settled: SessionStoreEntry[] | null =
      entries !== null && run !== undefined && isOpenedRun(run)
        ? entries.slice(0, run.baselineEntryCount)
        : entries;
    const { attachmentsById, attachmentsByMessageId } =
      indexAttachments(attachmentRecords);
    deliver(
      settled
        ? projectTranscriptToMessages(settled, {
            attachmentsById,
            attachmentsByMessageId,
            turnTracesByToolCallId,
          })
        : [],
    );
    return;
  }
}

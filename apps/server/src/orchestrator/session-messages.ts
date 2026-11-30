import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type { ChatMessageDto } from '@bots/protocol';
import type { BotsRepository } from '../repositories/types.js';
import { projectTranscriptToMessages } from '../transcript/projection.js';
import type { BotsSessionStore } from '../transcript/session-store.js';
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
      const messages = await loadGroupMessages(reader.repository, sessionId);
      if (reader.runLog.get(sessionId)?.latest !== runs) {
        continue;
      }
      const tracked = reader.activeRunOf(sessionId);
      deliver(
        tracked?.groupBaselineCount !== undefined
          ? messages.slice(0, tracked.groupBaselineCount)
          : messages,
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
    const entries: SessionStoreEntry[] | null =
      await reader.sessionStore.loadMainTranscript(sdkSessionId);
    if (reader.runLog.get(sessionId)?.latest !== runs) {
      continue;
    }
    const run = reader.activeRunOf(sessionId)?.run;
    const settled =
      entries !== null && run !== undefined && isOpenedRun(run)
        ? entries.slice(0, run.baselineEntryCount)
        : entries;
    deliver(settled ? projectTranscriptToMessages(settled) : []);
    return;
  }
}

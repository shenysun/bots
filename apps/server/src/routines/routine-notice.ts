import { randomUUID } from 'node:crypto';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type { ChatMessageDto } from '@bots/protocol';
import { appendGroupMessage } from '../orchestrator/group-history.js';
import {
  AUTO_PAUSE_FAILURE_THRESHOLD,
  type RoutineRecord,
} from '../repositories/routine-types.js';
import type { BotsRepository } from '../repositories/types.js';
import {
  HOST_TRANSCRIPT_PROJECT_KEY,
  type BotsSessionStore,
} from '../transcript/session-store.js';

export interface RoutineAutoPauseNoticeDeps {
  readonly repository: BotsRepository;
  readonly sessionStore: BotsSessionStore;
  readonly routine: RoutineRecord;
  readonly lastError: string | null;
  readonly now?: Date;
}

function buildAutoPauseNoticeText(
  routineName: string,
  lastError: string | null,
): string {
  const reason = lastError?.trim();
  const detail = reason ? ` Last error: ${reason}` : '';
  return `Routine "${routineName}" has been automatically paused after ${AUTO_PAUSE_FAILURE_THRESHOLD} consecutive failures.${detail} Re-enable it when you are ready to resume.`;
}

/**
 * Persists an auto-pause notice directly into the Routine's target Bot Thread
 * or Group history so the user sees why the Routine stopped running, returning
 * the persisted message DTO once storage has settled.
 */
export async function postRoutineAutoPauseNotice(
  deps: RoutineAutoPauseNoticeDeps,
): Promise<ChatMessageDto | null> {
  const { repository, sessionStore, routine } = deps;
  const now = deps.now ?? new Date();
  const timestamp = now.toISOString();
  const text = buildAutoPauseNoticeText(routine.name, deps.lastError);

  if (routine.target.type === 'group') {
    const group = await repository.findGroupByIdForUser(
      routine.target.id,
      routine.userId,
    );
    if (!group) {
      return null;
    }
    const noticeMessage: ChatMessageDto = {
      id: randomUUID(),
      role: 'assistant',
      content: text,
      createdAt: timestamp,
    };
    await appendGroupMessage(repository, group.id, noticeMessage);
    return noticeMessage;
  }

  const bot = await repository.findBotRecordByIdForUser(
    routine.target.id,
    routine.userId,
  );
  if (!bot) {
    return null;
  }
  let sdkSessionId = bot.sdkSessionId;
  if (!sdkSessionId) {
    const allocated = randomUUID();
    const updated = await repository.updateBotSdkSessionId(
      bot.id,
      routine.userId,
      allocated,
    );
    if (!updated) {
      return null;
    }
    sdkSessionId = allocated;
  }

  const messageId = randomUUID();
  const entry: SessionStoreEntry = {
    type: 'assistant',
    uuid: messageId,
    timestamp,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  };
  await sessionStore.append(
    { projectKey: HOST_TRANSCRIPT_PROJECT_KEY, sessionId: sdkSessionId },
    [entry],
  );
  await sessionStore.settle();
  return {
    id: messageId,
    role: 'assistant',
    content: text,
    createdAt: timestamp,
  };
}

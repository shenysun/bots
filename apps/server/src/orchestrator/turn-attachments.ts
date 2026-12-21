import type {
  AttachmentRecord,
  AttachmentScopeType,
} from '../repositories/attachment-types.js';
import type { BotsRepository } from '../repositories/types.js';
import { InvalidAttachmentError } from './session-errors.js';

export const DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE = 10;

export function normalizeAttachmentIds(
  attachmentIds: readonly string[] | undefined,
  maxPerMessage: number,
): string[] {
  if (!attachmentIds || attachmentIds.length === 0) {
    return [];
  }
  if (attachmentIds.length > maxPerMessage) {
    throw new InvalidAttachmentError(
      `Too many attachments: maximum ${maxPerMessage} per message`,
    );
  }
  const uniqueIds = [...new Set(attachmentIds)];
  if (uniqueIds.length > maxPerMessage) {
    throw new InvalidAttachmentError(
      `Too many attachments: maximum ${maxPerMessage} per message`,
    );
  }
  return uniqueIds;
}

/**
 * Pre-validates that all requested attachments exist, belong to `userId`, and
 * are currently `pending` before a chat run is claimed.
 */
export async function prevalidatePendingAttachments(
  repository: BotsRepository,
  userId: string,
  uniqueIds: readonly string[],
): Promise<AttachmentRecord[]> {
  if (uniqueIds.length === 0) {
    return [];
  }
  const records = await repository.findAttachmentsByIdsForUser(
    userId,
    uniqueIds,
  );
  if (records.length !== uniqueIds.length) {
    throw new InvalidAttachmentError('Attachment not found or not owned by user');
  }
  for (const record of records) {
    if (record.status !== 'pending') {
      throw new InvalidAttachmentError(
        'Attachment is already bound to another message',
      );
    }
  }
  return records;
}

/**
 * Atomically binds validated `uniqueIds` to the turn's message.
 */
export async function bindAttachmentsOrThrow(
  repository: BotsRepository,
  input: {
    userId: string;
    attachmentIds: readonly string[];
    scopeType: AttachmentScopeType;
    scopeId: string;
    messageId: string;
  },
): Promise<AttachmentRecord[]> {
  if (input.attachmentIds.length === 0) {
    return [];
  }
  const bound = await repository.bindAttachmentsToMessage(input);
  if (bound.length !== input.attachmentIds.length) {
    throw new InvalidAttachmentError(
      'One or more attachments are unavailable or already bound to another message',
    );
  }
  return bound;
}

/**
 * Normalizes and pre-validates `attachmentIds` before claiming a chat run.
 */
export async function prepareTurnAttachments(
  repository: BotsRepository,
  userId: string,
  attachmentIds: readonly string[] | undefined,
  maxPerMessage = DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE,
): Promise<{
  readonly uniqueIds: string[];
  readonly pendingRecords: AttachmentRecord[];
}> {
  const uniqueIds = normalizeAttachmentIds(attachmentIds, maxPerMessage);
  const pendingRecords = await prevalidatePendingAttachments(
    repository,
    userId,
    uniqueIds,
  );
  return { uniqueIds, pendingRecords };
}

/**
 * Binds `attachmentIds` to a claimed Thread or Group run, failing the run
 * record if binding fails (e.g. due to a concurrent bind race).
 */
export async function bindTurnAttachments(
  repository: BotsRepository,
  input: {
    runId: string;
    userId: string;
    scopeType: AttachmentScopeType;
    sessionId: string;
    messageId: string;
    attachmentIds: readonly string[];
  },
): Promise<AttachmentRecord[]> {
  if (input.attachmentIds.length === 0) {
    return [];
  }
  try {
    return await bindAttachmentsOrThrow(repository, {
      userId: input.userId,
      attachmentIds: input.attachmentIds,
      scopeType: input.scopeType,
      scopeId: input.sessionId,
      messageId: input.messageId,
    });
  } catch (err) {
    await repository.finishChatRun(input.runId, {
      status: 'failed',
      errorCode: 'VALIDATION_ERROR',
      errorMessage: err instanceof Error ? err.message : 'Invalid attachments',
    });
    throw err;
  }
}

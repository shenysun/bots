import { randomUUID } from 'node:crypto';
import type {
  AttachmentDto,
  ModelTier,
  PendingChatMessage,
  RoutineTriggerMeta,
  WsMethodMap,
} from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import type { WsConnectionRegistry } from '../ws/connection.js';
import { SessionNotFoundError } from './session-errors.js';
import type { TrackedRun } from './session-orchestrator-types.js';

type ChatSendParams = WsMethodMap['chat.send']['params'];
export type ChatSendInput = ChatSendParams & {
  readonly userId: string;
  readonly autoUnarchive?: boolean;
  readonly routineMeta?: RoutineTriggerMeta;
  readonly routineModelTier?: ModelTier | null;
  readonly rejectIfPending?: boolean;
  readonly onRunClaimed?: (runId: string) => void;
};
type ChatSendResult = WsMethodMap['chat.send']['result'];
type ChatPendingInterruptResult =
  WsMethodMap['chat.pending.interrupt']['result'];

export interface StoredPendingMessage {
  readonly id: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly content: string;
  readonly attachmentIds: readonly string[];
  readonly attachments: readonly AttachmentDto[];
  readonly mentionBotIds?: readonly string[];
  readonly mentionAll?: boolean;
  readonly clientMessageId?: string;
  readonly clientTimezone?: string;
  readonly onRunClaimed?: (runId: string) => void;
  readonly createdAt: string;
}

export interface EnqueuePendingMessageInput {
  readonly sessionId: string;
  readonly userId: string;
  readonly content: string;
  readonly attachmentIds: readonly string[];
  readonly attachments: readonly AttachmentDto[];
  readonly mentionBotIds?: readonly string[];
  readonly mentionAll?: boolean;
  readonly clientMessageId?: string;
  readonly clientTimezone?: string;
  readonly onRunClaimed?: (runId: string) => void;
}

export interface PendingCoordinatorHost {
  readonly registry: WsConnectionRegistry;
  readonly logger: FastifyBaseLogger;
  hasActiveRun(sessionId: string): boolean;
  activeRunOf(sessionId: string): TrackedRun | undefined;
  dispatchTurn(input: ChatSendInput): Promise<ChatSendResult>;
}

export function toPendingChatMessageDto(
  entry: StoredPendingMessage,
): PendingChatMessage {
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    content: entry.content,
    ...(entry.attachments.length > 0
      ? { attachments: [...entry.attachments] }
      : {}),
    ...(entry.mentionBotIds && entry.mentionBotIds.length > 0
      ? { mentionBotIds: [...entry.mentionBotIds] }
      : {}),
    ...(entry.mentionAll ? { mentionAll: true } : {}),
    ...(entry.clientMessageId ? { clientMessageId: entry.clientMessageId } : {}),
    createdAt: entry.createdAt,
  };
}

/**
 * Coordinates the single-slot in-memory pending message buffer per Session:
 * queueing, replacement, WebSocket broadcast, post-settlement auto-drain, and
 * explicit interrupt-and-send.
 */
export class PendingMessageCoordinator {
  private readonly slots = new Map<string, StoredPendingMessage>();
  private readonly suppressAutoDrainRunIds = new Set<string>();
  private disposing = false;

  constructor(private readonly host: PendingCoordinatorHost) {}

  getDto(sessionId: string): PendingChatMessage | null {
    const entry = this.slots.get(sessionId);
    return entry ? toPendingChatMessageDto(entry) : null;
  }

  has(sessionId: string): boolean {
    return this.slots.has(sessionId);
  }

  findDuplicate(
    sessionId: string,
    clientMessageId: string,
  ): ChatSendResult | null {
    const entry = this.slots.get(sessionId);
    if (entry?.clientMessageId !== clientMessageId) {
      return null;
    }
    return {
      runId: null,
      sessionId,
      deduplicated: true,
      queued: true,
      pendingMessage: toPendingChatMessageDto(entry),
    };
  }

  enqueue(input: EnqueuePendingMessageInput): ChatSendResult {
    const entry: StoredPendingMessage = {
      id: randomUUID(),
      sessionId: input.sessionId,
      userId: input.userId,
      content: input.content,
      attachmentIds: [...input.attachmentIds],
      attachments: [...input.attachments],
      ...(input.mentionBotIds && input.mentionBotIds.length > 0
        ? { mentionBotIds: [...input.mentionBotIds] }
        : {}),
      ...(input.mentionAll ? { mentionAll: true } : {}),
      ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
      ...(input.clientTimezone ? { clientTimezone: input.clientTimezone } : {}),
      ...(input.onRunClaimed ? { onRunClaimed: input.onRunClaimed } : {}),
      createdAt: new Date().toISOString(),
    };
    this.slots.set(input.sessionId, entry);
    const pendingMessage = toPendingChatMessageDto(entry);
    this.broadcast(input.userId, input.sessionId, pendingMessage);
    return { runId: null, sessionId: input.sessionId, queued: true, pendingMessage };
  }

  scheduleDrain(sessionId: string, runId: string): void {
    if (this.disposing || this.suppressAutoDrainRunIds.delete(runId)) {
      return;
    }
    if (!this.slots.has(sessionId)) {
      return;
    }
    queueMicrotask(() => {
      if (this.disposing || this.host.hasActiveRun(sessionId)) {
        return;
      }
      const pending = this.take(sessionId);
      if (!pending) {
        return;
      }
      this.broadcast(pending.userId, sessionId, null);
      void this.dispatch(pending).catch((err: unknown) => {
        this.host.logger.error(
          { err, sessionId },
          'Failed to dispatch pending chat message',
        );
      });
    });
  }

  async interruptAndSend(sessionId: string): Promise<ChatPendingInterruptResult> {
    if (!this.slots.has(sessionId)) {
      return { sessionId, interruptedRunId: null, dispatchedRunId: null };
    }
    const tracked = this.host.activeRunOf(sessionId);
    let interruptedRunId: string | null = null;
    if (tracked) {
      interruptedRunId = tracked.run.runId;
      this.suppressAutoDrainRunIds.add(tracked.run.runId);
      tracked.run.controller.abort();
      await tracked.done;
    }
    const pending = this.take(sessionId);
    if (!pending) {
      return { sessionId, interruptedRunId, dispatchedRunId: null };
    }
    this.broadcast(pending.userId, sessionId, null);
    const dispatched = await this.dispatch(pending);
    return {
      sessionId,
      interruptedRunId,
      dispatchedRunId: dispatched?.runId ?? null,
    };
  }

  clearForSession(sessionId: string, suppressRunId?: string): void {
    if (suppressRunId) {
      this.suppressAutoDrainRunIds.add(suppressRunId);
    }
    const removed = this.take(sessionId);
    if (removed) {
      this.broadcast(removed.userId, sessionId, null);
    }
  }

  dispose(): void {
    this.disposing = true;
    this.slots.clear();
  }

  private take(sessionId: string): StoredPendingMessage | null {
    const entry = this.slots.get(sessionId) ?? null;
    if (entry) {
      this.slots.delete(sessionId);
    }
    return entry;
  }

  private async dispatch(
    pending: StoredPendingMessage,
  ): Promise<ChatSendResult | null> {
    try {
      return await this.host.dispatchTurn({
        userId: pending.userId,
        sessionId: pending.sessionId,
        content: pending.content,
        ...(pending.attachmentIds.length > 0
          ? { attachmentIds: [...pending.attachmentIds] }
          : {}),
        ...(pending.mentionBotIds && pending.mentionBotIds.length > 0
          ? { mentionBotIds: [...pending.mentionBotIds] }
          : {}),
        ...(pending.mentionAll ? { mentionAll: true } : {}),
        ...(pending.clientMessageId
          ? { clientMessageId: pending.clientMessageId }
          : {}),
        ...(pending.clientTimezone
          ? { clientTimezone: pending.clientTimezone }
          : {}),
        ...(pending.onRunClaimed ? { onRunClaimed: pending.onRunClaimed } : {}),
      });
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return null;
      }
      throw err;
    }
  }

  private broadcast(
    userId: string,
    sessionId: string,
    pendingMessage: PendingChatMessage | null,
  ): void {
    this.host.registry.broadcastToUser(userId, 'chat.pending.updated', {
      sessionId,
      pendingMessage,
    });
  }
}

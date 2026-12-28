import { randomUUID } from 'node:crypto';
import type {
  AttachmentDto,
  ModelTier,
  PendingChatMessage,
  ProtocolError,
  RoutineTriggerMeta,
  TurnOverrides,
  WsMethodMap,
} from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import type { WsConnectionRegistry } from '../ws/connection.js';
import {
  InvalidAttachmentError,
  InvalidTurnOverrideError,
  SessionNotFoundError,
} from './session-errors.js';
import type { TrackedRun } from './session-orchestrator-types.js';

export interface RoutineBudgetOverride {
  readonly maxSteps: number | null;
  readonly maxSpendUsd: number | null;
}

type ChatSendParams = WsMethodMap['chat.send']['params'];
export type ChatSendInput = ChatSendParams & {
  readonly userId: string;
  readonly autoUnarchive?: boolean;
  readonly routineMeta?: RoutineTriggerMeta;
  readonly routineModelTier?: ModelTier | null;
  readonly routineBudget?: RoutineBudgetOverride;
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
  readonly turnOverrides?: TurnOverrides;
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
  readonly turnOverrides?: TurnOverrides;
  readonly onRunClaimed?: (runId: string) => void;
}

export interface PendingCoordinatorHost {
  readonly registry: Pick<WsConnectionRegistry, 'broadcastToUser'>;
  readonly logger: Pick<FastifyBaseLogger, 'error'>;
  hasActiveRun(sessionId: string): boolean;
  activeRunOf(sessionId: string): TrackedRun | undefined;
  validatePending?(pending: StoredPendingMessage): Promise<void>;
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
    ...(entry.turnOverrides ? { turnOverrides: entry.turnOverrides } : {}),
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
  private readonly drainingSessions = new Set<string>();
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
      ...(input.turnOverrides ? { turnOverrides: input.turnOverrides } : {}),
      ...(input.onRunClaimed ? { onRunClaimed: input.onRunClaimed } : {}),
      createdAt: new Date().toISOString(),
    };
    this.slots.set(input.sessionId, entry);
    const pendingMessage = toPendingChatMessageDto(entry);
    this.broadcast(input.userId, input.sessionId, pendingMessage);
    return { runId: null, sessionId: input.sessionId, queued: true, pendingMessage };
  }

  scheduleDrain(sessionId: string, runId: string): void {
    if (this.disposing || this.suppressAutoDrainRunIds.delete(runId)) return;
    if (!this.slots.has(sessionId) || this.drainingSessions.has(sessionId)) {
      return;
    }
    this.enqueueDrainMicrotask(sessionId);
  }

  async interruptAndSend(sessionId: string): Promise<ChatPendingInterruptResult> {
    const existing = this.slots.get(sessionId);
    if (!existing) {
      return { sessionId, interruptedRunId: null, dispatchedRunId: null };
    }
    await this.host.validatePending?.(existing);
    if (this.slots.get(sessionId) !== existing) {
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
    this.drainingSessions.clear();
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
        ...(pending.turnOverrides
          ? { turnOverrides: pending.turnOverrides }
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

  private enqueueDrainMicrotask(sessionId: string): void {
    queueMicrotask(() => {
      if (
        this.disposing ||
        this.host.hasActiveRun(sessionId) ||
        this.drainingSessions.has(sessionId)
      ) {
        return;
      }
      const pending = this.slots.get(sessionId);
      if (!pending) return;
      void this.drainPending(pending);
    });
  }

  private async drainPending(pending: StoredPendingMessage): Promise<void> {
    const { sessionId } = pending;
    if (this.drainingSessions.has(sessionId)) return;
    this.drainingSessions.add(sessionId);
    let took = false;
    try {
      await this.host.validatePending?.(pending);
      if (this.disposing) return;
      if (
        this.slots.get(sessionId) !== pending ||
        this.host.hasActiveRun(sessionId)
      ) {
        return;
      }
      this.slots.delete(sessionId);
      took = true;
      this.broadcast(pending.userId, sessionId, null);
      await this.dispatch(pending);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        if (!took && this.slots.get(sessionId) === pending) {
          this.slots.delete(sessionId);
          this.broadcast(pending.userId, sessionId, null);
        }
        return;
      }
      if (
        err instanceof InvalidTurnOverrideError ||
        err instanceof InvalidAttachmentError
      ) {
        const error = { code: 'VALIDATION_ERROR' as const, message: err.message };
        if (!took) {
          if (this.slots.get(sessionId) === pending) {
            this.slots.delete(sessionId);
            this.broadcast(pending.userId, sessionId, null, error);
          }
        } else if (!this.slots.has(sessionId)) {
          this.broadcast(pending.userId, sessionId, null, error);
        }
        return;
      }
      if (!took && this.slots.get(sessionId) === pending) {
        this.slots.delete(sessionId);
        this.broadcast(pending.userId, sessionId, null);
      }
      this.host.logger.error(
        { err, sessionId },
        'Failed to dispatch pending chat message',
      );
    } finally {
      this.drainingSessions.delete(sessionId);
      // If a newer pending slot arrived and the session is already idle, drain it now.
      const current = this.slots.get(sessionId);
      if (
        !this.disposing &&
        current &&
        current !== pending &&
        !this.host.hasActiveRun(sessionId)
      ) {
        this.enqueueDrainMicrotask(sessionId);
      }
    }
  }

  private broadcast(
    userId: string,
    sessionId: string,
    pendingMessage: PendingChatMessage | null,
    error?: ProtocolError,
  ): void {
    this.host.registry.broadcastToUser(userId, 'chat.pending.updated', {
      sessionId,
      pendingMessage,
      ...(error ? { error } : {}),
    });
  }
}

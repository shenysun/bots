import { randomUUID } from 'node:crypto';
import type {
  AttachmentRecord,
  AttachmentScopeType,
  AttachmentStore,
  BindAttachmentsInput,
  CreateAttachmentInput,
} from './attachment-types.js';

export class InMemoryAttachmentStore implements AttachmentStore {
  private readonly recordsById = new Map<string, AttachmentRecord>();

  async createAttachment(
    input: CreateAttachmentInput,
  ): Promise<AttachmentRecord> {
    const id = input.id ?? randomUUID();
    const record: AttachmentRecord = {
      id,
      userId: input.userId,
      scopeType: null,
      scopeId: null,
      messageId: null,
      filename: input.filename,
      mimeType: input.mimeType,
      kind: input.kind,
      sizeBytes: input.sizeBytes,
      storageDriver: input.storageDriver,
      storageKey: input.storageKey,
      status: 'pending',
      createdAt: (input.createdAt ?? new Date()).toISOString(),
      boundAt: null,
    };
    this.recordsById.set(id, record);
    return { ...record };
  }

  async findAttachmentById(
    attachmentId: string,
  ): Promise<AttachmentRecord | null> {
    const record = this.recordsById.get(attachmentId);
    return record ? { ...record } : null;
  }

  async findAttachmentsByIdsForUser(
    userId: string,
    attachmentIds: readonly string[],
  ): Promise<AttachmentRecord[]> {
    const results: AttachmentRecord[] = [];
    for (const id of attachmentIds) {
      const record = this.recordsById.get(id);
      if (record && record.userId === userId) {
        results.push({ ...record });
      }
    }
    return results;
  }

  async bindAttachmentsToMessage(
    input: BindAttachmentsInput,
  ): Promise<AttachmentRecord[]> {
    const uniqueIds = [...new Set(input.attachmentIds)];
    if (uniqueIds.length === 0) {
      return [];
    }
    const found: AttachmentRecord[] = [];
    for (const id of uniqueIds) {
      const record = this.recordsById.get(id);
      if (!record || record.userId !== input.userId) {
        return [];
      }
      const alreadyBoundHere =
        record.status === 'bound' &&
        record.scopeType === input.scopeType &&
        record.scopeId === input.scopeId &&
        record.messageId === input.messageId;
      if (record.status !== 'pending' && !alreadyBoundHere) {
        return [];
      }
      found.push(record);
    }

    const boundAtIso = (input.boundAt ?? new Date()).toISOString();
    const updated: AttachmentRecord[] = [];
    for (const record of found) {
      const next: AttachmentRecord = {
        ...record,
        scopeType: input.scopeType,
        scopeId: input.scopeId,
        messageId: input.messageId,
        status: 'bound',
        boundAt: record.boundAt ?? boundAtIso,
      };
      this.recordsById.set(record.id, next);
      updated.push({ ...next });
    }
    return updated;
  }

  async listAttachmentsByMessageIds(
    userId: string,
    messageIds: readonly string[],
  ): Promise<AttachmentRecord[]> {
    if (messageIds.length === 0) {
      return [];
    }
    const idSet = new Set(messageIds);
    const results: AttachmentRecord[] = [];
    for (const record of this.recordsById.values()) {
      if (
        record.userId === userId &&
        record.messageId !== null &&
        idSet.has(record.messageId)
      ) {
        results.push({ ...record });
      }
    }
    return results.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listAttachmentsByScope(
    scopeType: AttachmentScopeType,
    scopeId: string,
  ): Promise<AttachmentRecord[]> {
    const results: AttachmentRecord[] = [];
    for (const record of this.recordsById.values()) {
      if (record.scopeType === scopeType && record.scopeId === scopeId) {
        results.push({ ...record });
      }
    }
    return results;
  }

  async listExpiredPendingAttachments(
    olderThan: Date,
    limit = 100,
  ): Promise<AttachmentRecord[]> {
    const cutoff = olderThan.getTime();
    const results: AttachmentRecord[] = [];
    for (const record of this.recordsById.values()) {
      if (
        record.status === 'pending' &&
        new Date(record.createdAt).getTime() <= cutoff
      ) {
        results.push({ ...record });
        if (results.length >= limit) {
          break;
        }
      }
    }
    return results;
  }

  async deleteAttachmentsByIds(
    attachmentIds: readonly string[],
  ): Promise<number> {
    let count = 0;
    for (const id of attachmentIds) {
      if (this.recordsById.delete(id)) {
        count += 1;
      }
    }
    return count;
  }
}

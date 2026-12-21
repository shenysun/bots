import type { AttachmentDto, AttachmentKind } from '@bots/protocol';
import type { AttachmentStorageDriver } from '../attachments/types.js';

export type AttachmentScopeType = 'thread' | 'group';
export type AttachmentStatus = 'pending' | 'bound';

export interface AttachmentRecord {
  id: string;
  userId: string;
  scopeType: AttachmentScopeType | null;
  scopeId: string | null;
  messageId: string | null;
  filename: string;
  mimeType: string;
  kind: AttachmentKind;
  sizeBytes: number;
  storageDriver: AttachmentStorageDriver;
  storageKey: string;
  status: AttachmentStatus;
  createdAt: string;
  boundAt: string | null;
}

export interface CreateAttachmentInput {
  id?: string;
  userId: string;
  filename: string;
  mimeType: string;
  kind: AttachmentKind;
  sizeBytes: number;
  storageDriver: AttachmentStorageDriver;
  storageKey: string;
  createdAt?: Date;
}

export interface BindAttachmentsInput {
  userId: string;
  attachmentIds: readonly string[];
  scopeType: AttachmentScopeType;
  scopeId: string;
  messageId: string;
  boundAt?: Date;
}

export function toAttachmentDto(record: AttachmentRecord): AttachmentDto {
  return {
    id: record.id,
    filename: record.filename,
    mimeType: record.mimeType,
    kind: record.kind,
    sizeBytes: record.sizeBytes,
    url: `/api/attachments/${encodeURIComponent(record.id)}`,
    createdAt: record.createdAt,
  };
}

export interface AttachmentStore {
  createAttachment(input: CreateAttachmentInput): Promise<AttachmentRecord>;
  findAttachmentById(attachmentId: string): Promise<AttachmentRecord | null>;
  findAttachmentsByIdsForUser(
    userId: string,
    attachmentIds: readonly string[],
  ): Promise<AttachmentRecord[]>;
  bindAttachmentsToMessage(
    input: BindAttachmentsInput,
  ): Promise<AttachmentRecord[]>;
  listAttachmentsByMessageIds(
    userId: string,
    messageIds: readonly string[],
  ): Promise<AttachmentRecord[]>;
  listAttachmentsByScope(
    scopeType: AttachmentScopeType,
    scopeId: string,
  ): Promise<AttachmentRecord[]>;
  listExpiredPendingAttachments(
    olderThan: Date,
    limit?: number,
  ): Promise<AttachmentRecord[]>;
  deleteAttachmentsByIds(attachmentIds: readonly string[]): Promise<number>;
}

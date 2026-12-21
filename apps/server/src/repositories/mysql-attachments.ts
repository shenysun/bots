import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, lte } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import type { AttachmentKind } from '@bots/protocol';
import type { AttachmentStorageDriver } from '../attachments/types.js';
import { botsAttachments } from '../db/schema.js';
import type {
  AttachmentRecord,
  AttachmentScopeType,
  AttachmentStatus,
  AttachmentStore,
  BindAttachmentsInput,
  CreateAttachmentInput,
} from './attachment-types.js';

function mapRow(row: typeof botsAttachments.$inferSelect): AttachmentRecord {
  return {
    id: row.id,
    userId: row.userId,
    scopeType: (row.scopeType as AttachmentScopeType | null) ?? null,
    scopeId: row.scopeId ?? null,
    messageId: row.messageId ?? null,
    filename: row.filename,
    mimeType: row.mimeType,
    kind: row.kind as AttachmentKind,
    sizeBytes: Number(row.sizeBytes),
    storageDriver: row.storageDriver as AttachmentStorageDriver,
    storageKey: row.storageKey,
    status: row.status as AttachmentStatus,
    createdAt: row.createdAt.toISOString(),
    boundAt: row.boundAt ? row.boundAt.toISOString() : null,
  };
}

class AttachmentBindError extends Error {
  constructor() {
    super('One or more attachments are unavailable or already bound');
    this.name = 'AttachmentBindError';
  }
}

export class MysqlAttachmentStore implements AttachmentStore {
  constructor(private readonly db: MySql2Database) {}

  async createAttachment(
    input: CreateAttachmentInput,
  ): Promise<AttachmentRecord> {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? new Date();
    const row = {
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
      status: 'pending' as const,
      createdAt,
      boundAt: null,
    };
    await this.db.insert(botsAttachments).values(row);
    return mapRow(row);
  }

  async findAttachmentById(
    attachmentId: string,
  ): Promise<AttachmentRecord | null> {
    const rows = await this.db
      .select()
      .from(botsAttachments)
      .where(eq(botsAttachments.id, attachmentId))
      .limit(1);
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async findAttachmentsByIdsForUser(
    userId: string,
    attachmentIds: readonly string[],
  ): Promise<AttachmentRecord[]> {
    const uniqueIds = [...new Set(attachmentIds)];
    if (uniqueIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .select()
      .from(botsAttachments)
      .where(
        and(
          eq(botsAttachments.userId, userId),
          inArray(botsAttachments.id, uniqueIds),
        ),
      );
    const byId = new Map(rows.map((r) => [r.id, mapRow(r)]));
    return attachmentIds
      .map((id) => byId.get(id))
      .filter((r): r is AttachmentRecord => r !== undefined);
  }

  async bindAttachmentsToMessage(
    input: BindAttachmentsInput,
  ): Promise<AttachmentRecord[]> {
    const uniqueIds = [...new Set(input.attachmentIds)];
    if (uniqueIds.length === 0) {
      return [];
    }
    try {
      return await this.db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(botsAttachments)
          .where(
            and(
              eq(botsAttachments.userId, input.userId),
              inArray(botsAttachments.id, uniqueIds),
            ),
          );
        if (rows.length !== uniqueIds.length) {
          return [];
        }
        for (const row of rows) {
          const alreadyBoundHere =
            row.status === 'bound' &&
            row.scopeType === input.scopeType &&
            row.scopeId === input.scopeId &&
            row.messageId === input.messageId;
          if (row.status !== 'pending' && !alreadyBoundHere) {
            return [];
          }
        }
        const boundAt = input.boundAt ?? new Date();
        const pendingIds = rows
          .filter((r) => r.status === 'pending')
          .map((r) => r.id);
        if (pendingIds.length > 0) {
          const [updateResult] = await tx
            .update(botsAttachments)
            .set({
              scopeType: input.scopeType,
              scopeId: input.scopeId,
              messageId: input.messageId,
              status: 'bound',
              boundAt,
            })
            .where(
              and(
                eq(botsAttachments.userId, input.userId),
                eq(botsAttachments.status, 'pending'),
                inArray(botsAttachments.id, pendingIds),
              ),
            );
          if (updateResult.affectedRows !== pendingIds.length) {
            throw new AttachmentBindError();
          }
        }
        const updated = await tx
          .select()
          .from(botsAttachments)
          .where(inArray(botsAttachments.id, uniqueIds));
        const byId = new Map(updated.map((r) => [r.id, mapRow(r)]));
        return uniqueIds
          .map((id) => byId.get(id))
          .filter((r): r is AttachmentRecord => r !== undefined);
      });
    } catch (err) {
      if (err instanceof AttachmentBindError) {
        return [];
      }
      throw err;
    }
  }

  async listAttachmentsByScope(
    scopeType: AttachmentScopeType,
    scopeId: string,
  ): Promise<AttachmentRecord[]> {
    const rows = await this.db
      .select()
      .from(botsAttachments)
      .where(
        and(
          eq(botsAttachments.scopeType, scopeType),
          eq(botsAttachments.scopeId, scopeId),
        ),
      );
    return rows.map(mapRow);
  }

  async listExpiredPendingAttachments(
    olderThan: Date,
    limit = 100,
  ): Promise<AttachmentRecord[]> {
    const rows = await this.db
      .select()
      .from(botsAttachments)
      .where(
        and(
          eq(botsAttachments.status, 'pending'),
          lte(botsAttachments.createdAt, olderThan),
        ),
      )
      .orderBy(asc(botsAttachments.createdAt))
      .limit(limit);
    return rows.map(mapRow);
  }

  async deleteAttachmentsByIds(
    attachmentIds: readonly string[],
  ): Promise<number> {
    const uniqueIds = [...new Set(attachmentIds)];
    if (uniqueIds.length === 0) {
      return 0;
    }
    await this.db
      .delete(botsAttachments)
      .where(inArray(botsAttachments.id, uniqueIds));
    return uniqueIds.length;
  }
}

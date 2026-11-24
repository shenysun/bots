import type {
  CloudSandboxRecord,
  CloudSandboxStatus,
  UpsertCloudSandboxInput,
} from './types.js';

/** In-memory store for Cloud Sandbox records, mirroring `MySqlSandboxHelpers`. */
export class InMemorySandboxStore {
  private readonly sandboxesByUserId = new Map<string, CloudSandboxRecord>();

  findByUserId(userId: string): CloudSandboxRecord | null {
    const record = this.sandboxesByUserId.get(userId);
    return record ? { ...record } : null;
  }

  upsert(input: UpsertCloudSandboxInput): CloudSandboxRecord {
    const now = new Date();
    const existing = this.sandboxesByUserId.get(input.userId);
    const record: CloudSandboxRecord = {
      userId: input.userId,
      sandboxId: input.sandboxId,
      workspaceRoot: input.workspaceRoot,
      status: input.status,
      lastActiveAt: now,
      statusUpdatedAt: now,
      createdAt: existing?.createdAt ?? now,
    };
    this.sandboxesByUserId.set(input.userId, record);
    return { ...record };
  }

  updateStatus(
    userId: string,
    status: CloudSandboxStatus,
  ): CloudSandboxRecord | null {
    const existing = this.sandboxesByUserId.get(userId);
    if (!existing) {
      return null;
    }
    const now = new Date();
    const updated: CloudSandboxRecord = {
      ...existing,
      status,
      statusUpdatedAt: now,
      lastActiveAt: now,
    };
    this.sandboxesByUserId.set(userId, updated);
    return { ...updated };
  }

  touchActivity(userId: string): void {
    const existing = this.sandboxesByUserId.get(userId);
    if (!existing) {
      return;
    }
    this.sandboxesByUserId.set(userId, {
      ...existing,
      lastActiveAt: new Date(),
    });
  }

  deleteByUserId(userId: string): void {
    this.sandboxesByUserId.delete(userId);
  }
}

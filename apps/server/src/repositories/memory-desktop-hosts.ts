import { randomUUID } from 'node:crypto';
import type { DesktopHostRecord, UpsertDesktopHostInput } from './types.js';

function keyOf(userId: string, machineId: string): string {
  return `${userId}:${machineId}`;
}

/** In-memory store for Desktop Host records, mirroring `MySqlDesktopHostHelpers`. */
export class InMemoryDesktopHostStore {
  private readonly hostsByKey = new Map<string, DesktopHostRecord>();

  listByUserId(userId: string): DesktopHostRecord[] {
    const result: DesktopHostRecord[] = [];
    for (const host of this.hostsByKey.values()) {
      if (host.userId === userId) {
        result.push({ ...host });
      }
    }
    return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  find(userId: string, machineId: string): DesktopHostRecord | null {
    const existing = this.hostsByKey.get(keyOf(userId, machineId));
    return existing ? { ...existing } : null;
  }

  upsert(input: UpsertDesktopHostInput): DesktopHostRecord {
    const nowIso = new Date().toISOString();
    const key = keyOf(input.userId, input.machineId);
    const existing = this.hostsByKey.get(key);
    const record: DesktopHostRecord = {
      id: existing?.id ?? randomUUID(),
      userId: input.userId,
      machineId: input.machineId,
      label: input.label,
      platform: input.platform,
      arch: input.arch,
      appVersion: input.appVersion,
      remoteUseEnabled: existing ? existing.remoteUseEnabled : true,
      lastSeenAt: nowIso,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.hostsByKey.set(key, record);
    return { ...record };
  }

  updateRemoteUse(
    userId: string,
    machineId: string,
    enabled: boolean,
  ): DesktopHostRecord | null {
    const key = keyOf(userId, machineId);
    const existing = this.hostsByKey.get(key);
    if (!existing) {
      return null;
    }
    const updated: DesktopHostRecord = {
      ...existing,
      remoteUseEnabled: enabled,
      updatedAt: new Date().toISOString(),
    };
    this.hostsByKey.set(key, updated);
    return { ...updated };
  }

  touchLastSeen(
    userId: string,
    machineId: string,
    seenAt: Date = new Date(),
  ): void {
    const key = keyOf(userId, machineId);
    const existing = this.hostsByKey.get(key);
    if (!existing) {
      return;
    }
    const iso = seenAt.toISOString();
    this.hostsByKey.set(key, {
      ...existing,
      lastSeenAt: iso,
      updatedAt: iso,
    });
  }

  delete(userId: string, machineId: string): boolean {
    return this.hostsByKey.delete(keyOf(userId, machineId));
  }
}

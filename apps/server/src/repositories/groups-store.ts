import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import type { GroupDto } from '@bots/protocol';
import { botsBots, botsGroupMembers, botsGroups } from '../db/schema.js';
import { cascadeDeleteChannelBindingsByTargetTx } from './mysql-channels.js';
import { cascadeDeleteRoutinesByTargetTx } from './mysql-routines.js';
import {
  InvalidGroupMembersError,
  type CreateGroupInput,
  type GroupUpdatePatch,
  type RemoveBotFromGroupsResult,
} from './types.js';

function dedupeMemberIds(memberBotIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of memberBotIds) {
    const id = raw.trim();
    if (id.length > 0 && !seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  if (unique.length === 0) {
    throw new InvalidGroupMembersError();
  }
  return unique;
}

interface StoredGroup extends GroupDto {
  deletedAt: Date | null;
}

function toGroupDto(stored: StoredGroup): GroupDto {
  const { deletedAt: _del, ...dto } = stored;
  return { ...dto, memberBotIds: [...dto.memberBotIds] };
}

function toMySqlGroupDto(
  row: typeof botsGroups.$inferSelect,
  memberBotIds: string[],
  overrides?: { name?: string; description?: string; updatedAt?: Date },
): GroupDto {
  return {
    id: row.id,
    userId: row.userId,
    name: overrides?.name ?? row.name,
    description: overrides?.description ?? row.description,
    memberBotIds,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: (overrides?.updatedAt ?? row.updatedAt).toISOString(),
  };
}

export class InMemoryGroupsStore {
  private readonly groupsById = new Map<string, StoredGroup>();

  constructor(
    private readonly hasActiveBot: (botId: string, userId: string) => boolean,
  ) {}

  hasActiveGroup(groupId: string, userId: string): boolean {
    const group = this.groupsById.get(groupId);
    return (
      group !== undefined &&
      group.userId === userId &&
      group.deletedAt === null
    );
  }

  listByUserId(userId: string): GroupDto[] {
    return Array.from(this.groupsById.values())
      .filter((g) => g.userId === userId && g.deletedAt === null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(toGroupDto);
  }

  findByIdForUser(groupId: string, userId: string): GroupDto | null {
    const group = this.groupsById.get(groupId);
    if (!group || group.userId !== userId || group.deletedAt !== null) {
      return null;
    }
    return toGroupDto(group);
  }

  create(input: CreateGroupInput): GroupDto {
    const memberBotIds = dedupeMemberIds(input.memberBotIds);
    for (const botId of memberBotIds) {
      if (!this.hasActiveBot(botId, input.userId)) {
        throw new InvalidGroupMembersError(`Bot not found: ${botId}`);
      }
    }
    const nowIso = new Date().toISOString();
    const stored: StoredGroup = {
      id: randomUUID(),
      userId: input.userId,
      name: input.name.trim(),
      description: (input.description ?? '').trim(),
      memberBotIds,
      archivedAt: null,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.groupsById.set(stored.id, stored);
    return toGroupDto(stored);
  }

  update(
    groupId: string,
    userId: string,
    patch: GroupUpdatePatch,
  ): GroupDto | null {
    const existing = this.groupsById.get(groupId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }
    let nextMemberBotIds = existing.memberBotIds;
    if (patch.memberBotIds !== undefined) {
      nextMemberBotIds = dedupeMemberIds(patch.memberBotIds);
      for (const botId of nextMemberBotIds) {
        if (!this.hasActiveBot(botId, userId)) {
          throw new InvalidGroupMembersError(`Bot not found: ${botId}`);
        }
      }
    }
    const updated: StoredGroup = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.description !== undefined
        ? { description: patch.description.trim() }
        : {}),
      memberBotIds: nextMemberBotIds,
      updatedAt: new Date().toISOString(),
    };
    this.groupsById.set(groupId, updated);
    return toGroupDto(updated);
  }

  setArchived(
    groupId: string,
    userId: string,
    archived: boolean,
  ): GroupDto | null {
    const existing = this.groupsById.get(groupId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }
    const nextArchivedAt = archived
      ? (existing.archivedAt ?? new Date().toISOString())
      : null;
    const updated: StoredGroup = {
      ...existing,
      archivedAt: nextArchivedAt,
    };
    this.groupsById.set(groupId, updated);
    return toGroupDto(updated);
  }

  delete(groupId: string, userId: string): boolean {
    const existing = this.groupsById.get(groupId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return false;
    }
    this.groupsById.set(groupId, {
      ...existing,
      deletedAt: new Date(),
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  removeBotFromGroups(
    botId: string,
    userId: string,
  ): RemoveBotFromGroupsResult {
    const updatedGroups: GroupDto[] = [];
    const deletedGroupIds: string[] = [];
    const now = new Date();
    const nowIso = now.toISOString();

    for (const group of this.groupsById.values()) {
      if (
        group.userId !== userId ||
        group.deletedAt !== null ||
        !group.memberBotIds.includes(botId)
      ) {
        continue;
      }
      const remaining = group.memberBotIds.filter((id) => id !== botId);
      if (remaining.length === 0) {
        this.groupsById.set(group.id, {
          ...group,
          memberBotIds: [],
          deletedAt: now,
          updatedAt: nowIso,
        });
        deletedGroupIds.push(group.id);
      } else {
        const next: StoredGroup = {
          ...group,
          memberBotIds: remaining,
          updatedAt: nowIso,
        };
        this.groupsById.set(group.id, next);
        updatedGroups.push(toGroupDto(next));
      }
    }

    return { updatedGroups, deletedGroupIds };
  }
}

export class MySqlGroupsStore {
  constructor(private readonly db: MySql2Database) {}

  async listByUserId(userId: string): Promise<GroupDto[]> {
    const groupRows = await this.db
      .select()
      .from(botsGroups)
      .where(and(eq(botsGroups.userId, userId), isNull(botsGroups.deletedAt)))
      .orderBy(asc(botsGroups.createdAt));
    if (groupRows.length === 0) {
      return [];
    }
    const groupIds = groupRows.map((g) => g.id);
    const memberRows = await this.db
      .select()
      .from(botsGroupMembers)
      .where(inArray(botsGroupMembers.groupId, groupIds))
      .orderBy(asc(botsGroupMembers.position), asc(botsGroupMembers.createdAt));

    const membersByGroup = new Map<string, string[]>();
    for (const row of memberRows) {
      const list = membersByGroup.get(row.groupId) ?? [];
      list.push(row.botId);
      membersByGroup.set(row.groupId, list);
    }

    return groupRows
      .map((row) => toMySqlGroupDto(row, membersByGroup.get(row.id) ?? []))
      .filter((g) => g.memberBotIds.length > 0);
  }

  async findByIdForUser(
    groupId: string,
    userId: string,
  ): Promise<GroupDto | null> {
    const rows = await this.db
      .select()
      .from(botsGroups)
      .where(
        and(
          eq(botsGroups.id, groupId),
          eq(botsGroups.userId, userId),
          isNull(botsGroups.deletedAt),
        ),
      )
      .limit(1);
    const group = rows[0];
    if (!group) {
      return null;
    }
    const memberRows = await this.db
      .select({ botId: botsGroupMembers.botId })
      .from(botsGroupMembers)
      .where(eq(botsGroupMembers.groupId, groupId))
      .orderBy(asc(botsGroupMembers.position), asc(botsGroupMembers.createdAt));
    if (memberRows.length === 0) {
      return null;
    }
    return toMySqlGroupDto(
      group,
      memberRows.map((m) => m.botId),
    );
  }

  async create(input: CreateGroupInput): Promise<GroupDto> {
    const memberBotIds = dedupeMemberIds(input.memberBotIds);
    const now = new Date();
    const groupId = randomUUID();

    return this.db.transaction(async (tx) => {
      const ownedBots = await tx
        .select({ id: botsBots.id })
        .from(botsBots)
        .where(
          and(
            eq(botsBots.userId, input.userId),
            isNull(botsBots.deletedAt),
            inArray(botsBots.id, memberBotIds),
          ),
        );
      if (ownedBots.length !== memberBotIds.length) {
        throw new InvalidGroupMembersError();
      }

      const name = input.name.trim();
      const description = (input.description ?? '').trim();
      await tx.insert(botsGroups).values({
        id: groupId,
        userId: input.userId,
        name,
        description,
        archivedAt: null,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(botsGroupMembers).values(
        memberBotIds.map((botId, position) => ({
          groupId,
          botId,
          position,
          createdAt: now,
        })),
      );

      return {
        id: groupId,
        userId: input.userId,
        name,
        description,
        memberBotIds,
        archivedAt: null,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
    });
  }

  async update(
    groupId: string,
    userId: string,
    patch: GroupUpdatePatch,
  ): Promise<GroupDto | null> {
    const now = new Date();
    return this.db.transaction(async (tx) => {
      const existingRows = await tx
        .select()
        .from(botsGroups)
        .where(
          and(
            eq(botsGroups.id, groupId),
            eq(botsGroups.userId, userId),
            isNull(botsGroups.deletedAt),
          ),
        )
        .limit(1);
      const existing = existingRows[0];
      if (!existing) {
        return null;
      }

      let memberBotIds: string[];
      if (patch.memberBotIds !== undefined) {
        memberBotIds = dedupeMemberIds(patch.memberBotIds);
        const ownedBots = await tx
          .select({ id: botsBots.id })
          .from(botsBots)
          .where(
            and(
              eq(botsBots.userId, userId),
              isNull(botsBots.deletedAt),
              inArray(botsBots.id, memberBotIds),
            ),
          );
        if (ownedBots.length !== memberBotIds.length) {
          throw new InvalidGroupMembersError();
        }
        await tx
          .delete(botsGroupMembers)
          .where(eq(botsGroupMembers.groupId, groupId));
        await tx.insert(botsGroupMembers).values(
          memberBotIds.map((botId, position) => ({
            groupId,
            botId,
            position,
            createdAt: now,
          })),
        );
      } else {
        const currentMembers = await tx
          .select({ botId: botsGroupMembers.botId })
          .from(botsGroupMembers)
          .where(eq(botsGroupMembers.groupId, groupId))
          .orderBy(
            asc(botsGroupMembers.position),
            asc(botsGroupMembers.createdAt),
          );
        memberBotIds = currentMembers.map((m) => m.botId);
      }

      const name = patch.name !== undefined ? patch.name.trim() : existing.name;
      const description =
        patch.description !== undefined
          ? patch.description.trim()
          : existing.description;

      await tx
        .update(botsGroups)
        .set({ name, description, updatedAt: now })
        .where(eq(botsGroups.id, groupId));

      return toMySqlGroupDto(existing, memberBotIds, {
        name,
        description,
        updatedAt: now,
      });
    });
  }

  async setArchived(
    groupId: string,
    userId: string,
    archived: boolean,
  ): Promise<GroupDto | null> {
    return this.db.transaction(async (tx) => {
      const existingRows = await tx
        .select()
        .from(botsGroups)
        .where(
          and(
            eq(botsGroups.id, groupId),
            eq(botsGroups.userId, userId),
            isNull(botsGroups.deletedAt),
          ),
        )
        .limit(1);
      const existing = existingRows[0];
      if (!existing) {
        return null;
      }
      const memberRows = await tx
        .select({ botId: botsGroupMembers.botId })
        .from(botsGroupMembers)
        .where(eq(botsGroupMembers.groupId, groupId))
        .orderBy(
          asc(botsGroupMembers.position),
          asc(botsGroupMembers.createdAt),
        );
      if (memberRows.length === 0) {
        return null;
      }

      const nextArchivedAt = archived
        ? (existing.archivedAt ?? new Date())
        : null;
      if (
        (existing.archivedAt?.getTime() ?? null) !==
        (nextArchivedAt?.getTime() ?? null)
      ) {
        await tx
          .update(botsGroups)
          .set({ archivedAt: nextArchivedAt })
          .where(eq(botsGroups.id, groupId));
      }
      return toMySqlGroupDto(
        { ...existing, archivedAt: nextArchivedAt },
        memberRows.map((m) => m.botId),
      );
    });
  }

  async delete(groupId: string, userId: string): Promise<boolean> {
    const now = new Date();
    return this.db.transaction(async (tx) => {
      const existingRows = await tx
        .select({ id: botsGroups.id })
        .from(botsGroups)
        .where(
          and(
            eq(botsGroups.id, groupId),
            eq(botsGroups.userId, userId),
            isNull(botsGroups.deletedAt),
          ),
        )
        .limit(1);
      if (!existingRows[0]) {
        return false;
      }
      await tx
        .update(botsGroups)
        .set({ deletedAt: now, updatedAt: now })
        .where(eq(botsGroups.id, groupId));
      await cascadeDeleteRoutinesByTargetTx(tx, 'group', groupId, userId, now);
      await cascadeDeleteChannelBindingsByTargetTx(tx, 'group', groupId, userId);
      return true;
    });
  }

  async removeBotFromGroups(
    botId: string,
    userId: string,
  ): Promise<RemoveBotFromGroupsResult> {
    const now = new Date();
    return this.db.transaction(async (tx) => {
      const memberships = await tx
        .select({ groupId: botsGroupMembers.groupId })
        .from(botsGroupMembers)
        .where(eq(botsGroupMembers.botId, botId));
      if (memberships.length === 0) {
        return { updatedGroups: [], deletedGroupIds: [] };
      }
      const affectedGroupIds = memberships.map((m) => m.groupId);
      const groupRows = await tx
        .select()
        .from(botsGroups)
        .where(
          and(
            eq(botsGroups.userId, userId),
            isNull(botsGroups.deletedAt),
            inArray(botsGroups.id, affectedGroupIds),
          ),
        );
      if (groupRows.length === 0) {
        return { updatedGroups: [], deletedGroupIds: [] };
      }

      const validGroupIds = groupRows.map((g) => g.id);
      await tx
        .delete(botsGroupMembers)
        .where(
          and(
            eq(botsGroupMembers.botId, botId),
            inArray(botsGroupMembers.groupId, validGroupIds),
          ),
        );

      const remainingRows = await tx
        .select()
        .from(botsGroupMembers)
        .where(inArray(botsGroupMembers.groupId, validGroupIds))
        .orderBy(asc(botsGroupMembers.position), asc(botsGroupMembers.createdAt));

      const remainingByGroup = new Map<string, string[]>();
      for (const row of remainingRows) {
        const list = remainingByGroup.get(row.groupId) ?? [];
        list.push(row.botId);
        remainingByGroup.set(row.groupId, list);
      }

      const updatedGroups: GroupDto[] = [];
      const deletedGroupIds: string[] = [];

      for (const group of groupRows) {
        const remaining = remainingByGroup.get(group.id) ?? [];
        if (remaining.length === 0) {
          await tx
            .update(botsGroups)
            .set({ deletedAt: now, updatedAt: now })
            .where(eq(botsGroups.id, group.id));
          await cascadeDeleteRoutinesByTargetTx(
            tx,
            'group',
            group.id,
            userId,
            now,
          );
          await cascadeDeleteChannelBindingsByTargetTx(
            tx,
            'group',
            group.id,
            userId,
          );
          deletedGroupIds.push(group.id);
        } else {
          await tx
            .update(botsGroups)
            .set({ updatedAt: now })
            .where(eq(botsGroups.id, group.id));
          updatedGroups.push(
            toMySqlGroupDto(group, remaining, { updatedAt: now }),
          );
        }
      }

      return { updatedGroups, deletedGroupIds };
    });
  }
}

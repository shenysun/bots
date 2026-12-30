import type { BotDto, GroupDto, SkillDto } from '@bots/protocol';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import {
  botsBotConnectors,
  botsBotSecrets,
  botsBotSkills,
  botsBots,
  botsExecutionSecrets,
  botsGroupMembers,
  botsGroups,
  botsMcpConnectors,
  botsRoutines,
  botsSkills,
} from '../db/schema.js';
import type { PortabilityWorkspaceSnapshot } from '../portability/types.js';
import {
  toBotDto,
  toExecutionSecretDto,
  toMcpConnectorDto,
  toSkillDto,
} from './mappers.js';
import { mapRoutineRow } from './mysql-routines.js';
import {
  PortabilityArchivedBotError,
  PortabilitySourceBotNotFoundError,
} from './portability-types.js';

export type PortabilityQueryDb = Pick<MySql2Database, 'select'>;

function pushToMap(
  map: Map<string, string[]>,
  key: string,
  value: string,
): void {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
}

export async function loadWorkspaceSnapshotTx(
  db: PortabilityQueryDb,
  userId: string,
): Promise<PortabilityWorkspaceSnapshot> {
  const [
    botRows,
    skillRows,
    groupRows,
    routineRows,
    connectorRows,
    secretRows,
  ] = await Promise.all([
    db
      .select()
      .from(botsBots)
      .where(and(eq(botsBots.userId, userId), isNull(botsBots.deletedAt)))
      .orderBy(desc(botsBots.isDefault), asc(botsBots.createdAt)),
    db
      .select()
      .from(botsSkills)
      .where(and(eq(botsSkills.userId, userId), isNull(botsSkills.deletedAt)))
      .orderBy(asc(botsSkills.createdAt)),
    db
      .select()
      .from(botsGroups)
      .where(and(eq(botsGroups.userId, userId), isNull(botsGroups.deletedAt)))
      .orderBy(asc(botsGroups.createdAt)),
    db
      .select()
      .from(botsRoutines)
      .where(
        and(eq(botsRoutines.userId, userId), isNull(botsRoutines.deletedAt)),
      )
      .orderBy(asc(botsRoutines.createdAt)),
    db
      .select()
      .from(botsMcpConnectors)
      .where(
        and(
          eq(botsMcpConnectors.userId, userId),
          isNull(botsMcpConnectors.deletedAt),
        ),
      )
      .orderBy(asc(botsMcpConnectors.createdAt)),
    db
      .select()
      .from(botsExecutionSecrets)
      .where(eq(botsExecutionSecrets.userId, userId))
      .orderBy(asc(botsExecutionSecrets.createdAt)),
  ]);

  const botIds = botRows.map((r) => r.id);
  const groupIds = groupRows.map((r) => r.id);
  const activeSkillIds = new Set(skillRows.map((r) => r.id));
  const activeConnectorIds = new Set(connectorRows.map((r) => r.id));
  const activeSecretIds = new Set(secretRows.map((r) => r.id));

  const [botConnectorRows, botSkillRows, botSecretRows, groupMemberRows] =
    await Promise.all([
      botIds.length > 0
        ? db
            .select({
              botId: botsBotConnectors.botId,
              connectorId: botsBotConnectors.connectorId,
            })
            .from(botsBotConnectors)
            .where(inArray(botsBotConnectors.botId, botIds))
        : Promise.resolve([]),
      botIds.length > 0
        ? db
            .select({
              botId: botsBotSkills.botId,
              skillId: botsBotSkills.skillId,
            })
            .from(botsBotSkills)
            .where(inArray(botsBotSkills.botId, botIds))
        : Promise.resolve([]),
      botIds.length > 0
        ? db
            .select({
              botId: botsBotSecrets.botId,
              secretId: botsBotSecrets.secretId,
            })
            .from(botsBotSecrets)
            .where(inArray(botsBotSecrets.botId, botIds))
        : Promise.resolve([]),
      groupIds.length > 0
        ? db
            .select({
              groupId: botsGroupMembers.groupId,
              botId: botsGroupMembers.botId,
            })
            .from(botsGroupMembers)
            .where(inArray(botsGroupMembers.groupId, groupIds))
            .orderBy(
              asc(botsGroupMembers.position),
              asc(botsGroupMembers.createdAt),
            )
        : Promise.resolve([]),
    ]);

  const connectorsByBot = new Map<string, string[]>();
  for (const row of botConnectorRows) {
    if (activeConnectorIds.has(row.connectorId)) {
      pushToMap(connectorsByBot, row.botId, row.connectorId);
    }
  }

  const skillsByBot = new Map<string, string[]>();
  const botsBySkill = new Map<string, string[]>();
  for (const row of botSkillRows) {
    if (activeSkillIds.has(row.skillId)) {
      pushToMap(skillsByBot, row.botId, row.skillId);
      pushToMap(botsBySkill, row.skillId, row.botId);
    }
  }

  const secretsByBot = new Map<string, string[]>();
  for (const row of botSecretRows) {
    if (activeSecretIds.has(row.secretId)) {
      pushToMap(secretsByBot, row.botId, row.secretId);
    }
  }

  const membersByGroup = new Map<string, string[]>();
  for (const row of groupMemberRows) {
    pushToMap(membersByGroup, row.groupId, row.botId);
  }

  const bots: BotDto[] = botRows.map((row) =>
    toBotDto(
      row,
      connectorsByBot.get(row.id) ?? [],
      skillsByBot.get(row.id) ?? [],
      secretsByBot.get(row.id) ?? [],
    ),
  );
  const skills: SkillDto[] = skillRows.map((row) =>
    toSkillDto(row, botsBySkill.get(row.id) ?? []),
  );
  const groups: GroupDto[] = groupRows
    .map((row) => ({
      id: row.id,
      userId: row.userId,
      name: row.name,
      description: row.description,
      memberBotIds: membersByGroup.get(row.id) ?? [],
      archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }))
    .filter((g) => g.memberBotIds.length > 0);

  return {
    bots,
    skills,
    groups,
    routines: routineRows.map(mapRoutineRow),
    connectors: connectorRows.map(toMcpConnectorDto),
    secrets: secretRows.map(toExecutionSecretDto),
  };
}

export async function loadSingleBotSnapshotTx(
  db: PortabilityQueryDb,
  userId: string,
  botId: string,
): Promise<PortabilityWorkspaceSnapshot> {
  const botRows = await db
    .select()
    .from(botsBots)
    .where(
      and(
        eq(botsBots.id, botId),
        eq(botsBots.userId, userId),
        isNull(botsBots.deletedAt),
      ),
    )
    .limit(1);
  const botRow = botRows[0];
  if (!botRow) {
    throw new PortabilitySourceBotNotFoundError(botId);
  }
  if (botRow.archivedAt !== null) {
    throw new PortabilityArchivedBotError(botRow.id);
  }

  const [connJoinRows, skillJoinRows, secretJoinRows, routineRows] =
    await Promise.all([
      db
        .select({ connectorId: botsBotConnectors.connectorId })
        .from(botsBotConnectors)
        .where(eq(botsBotConnectors.botId, botId)),
      db
        .select({ skillId: botsBotSkills.skillId })
        .from(botsBotSkills)
        .where(eq(botsBotSkills.botId, botId)),
      db
        .select({ secretId: botsBotSecrets.secretId })
        .from(botsBotSecrets)
        .where(eq(botsBotSecrets.botId, botId)),
      db
        .select()
        .from(botsRoutines)
        .where(
          and(
            eq(botsRoutines.userId, userId),
            eq(botsRoutines.targetType, 'bot'),
            eq(botsRoutines.targetId, botId),
            isNull(botsRoutines.deletedAt),
          ),
        )
        .orderBy(asc(botsRoutines.createdAt)),
    ]);

  const connIds = connJoinRows.map((r) => r.connectorId);
  const skillIds = skillJoinRows.map((r) => r.skillId);
  const secretIds = secretJoinRows.map((r) => r.secretId);

  const [connRows, skillRows, secretRows] = await Promise.all([
    connIds.length > 0
      ? db
          .select()
          .from(botsMcpConnectors)
          .where(
            and(
              eq(botsMcpConnectors.userId, userId),
              isNull(botsMcpConnectors.deletedAt),
              inArray(botsMcpConnectors.id, connIds),
            ),
          )
          .orderBy(asc(botsMcpConnectors.createdAt))
      : Promise.resolve([]),
    skillIds.length > 0
      ? db
          .select()
          .from(botsSkills)
          .where(
            and(
              eq(botsSkills.userId, userId),
              isNull(botsSkills.deletedAt),
              inArray(botsSkills.id, skillIds),
            ),
          )
          .orderBy(asc(botsSkills.createdAt))
      : Promise.resolve([]),
    secretIds.length > 0
      ? db
          .select()
          .from(botsExecutionSecrets)
          .where(
            and(
              eq(botsExecutionSecrets.userId, userId),
              inArray(botsExecutionSecrets.id, secretIds),
            ),
          )
          .orderBy(asc(botsExecutionSecrets.createdAt))
      : Promise.resolve([]),
  ]);

  const activeConnIds = new Set(connRows.map((r) => r.id));
  const activeSkillIds = new Set(skillRows.map((r) => r.id));
  const activeSecretIds = new Set(secretRows.map((r) => r.id));

  const botDto = toBotDto(
    botRow,
    connIds.filter((id) => activeConnIds.has(id)),
    skillIds.filter((id) => activeSkillIds.has(id)),
    secretIds.filter((id) => activeSecretIds.has(id)),
  );

  return {
    bots: [botDto],
    skills: skillRows.map((row) => toSkillDto(row, [botRow.id])),
    groups: [],
    routines: routineRows.map(mapRoutineRow),
    connectors: connRows.map(toMcpConnectorDto),
    secrets: secretRows.map(toExecutionSecretDto),
  };
}

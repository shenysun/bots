import {
  PORTABILITY_MAX_BUNDLE_BYTES,
  PORTABILITY_SCHEMA_VERSION,
  getUtf8ByteLength,
  type BotDto,
  type ExportPreviewOmitted,
  type ExportPreviewResult,
  type GroupDto,
  type McpConnectorDto,
  type PortabilityScope,
  type PortabilityWarning,
  type PortableBot,
  type PortableBundleV1,
  type PortableConnectorDeclaration,
  type PortableGroup,
  type PortableRoutine,
  type PortableSecretDeclaration,
  type PortableSkill,
} from '@bots/protocol';
import { sanitizeConnectorUrl } from '../repositories/listing-types.js';
import type { RoutineRecord } from '../repositories/routine-types.js';
import { serializePortableBundleYaml } from './bundle-codec.js';
import {
  collectBundleLimitErrors,
  hasBlockingPortabilityFindings,
  scanPortableBundle,
} from './bundle-safety.js';
import type {
  BuildPortableBundleResult,
  PortabilityWorkspaceSnapshot,
} from './types.js';

const KEY_MAX_LENGTH = 64;

export class PortabilitySourceBotNotFoundError extends Error {
  constructor(botId: string) {
    super(`Source Bot not found: ${botId}`);
    this.name = 'PortabilitySourceBotNotFoundError';
  }
}

export class PortabilityArchivedBotError extends Error {
  constructor(botId: string) {
    super(`Archived Bot cannot be exported: ${botId}`);
    this.name = 'PortabilityArchivedBotError';
  }
}

export interface BuildPortableBundleOptions {
  readonly scope: PortabilityScope;
  readonly botId?: string;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareByNameThenId(
  a: { readonly name: string; readonly id: string },
  b: { readonly name: string; readonly id: string },
): number {
  const lowerCmp = compareStrings(
    a.name.trim().toLowerCase(),
    b.name.trim().toLowerCase(),
  );
  if (lowerCmp !== 0) return lowerCmp;
  const exactCmp = compareStrings(a.name, b.name);
  if (exactCmp !== 0) return exactCmp;
  return compareStrings(a.id, b.id);
}

function normalizeKeyBase(raw: string, fallback: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, KEY_MAX_LENGTH)
    .replace(/[-_]+$/g, '');
  if (normalized.length > 0 && /^[a-z0-9]/.test(normalized)) {
    return normalized;
  }
  return fallback;
}

function allocateDeterministicKey(
  raw: string,
  taken: Set<string>,
  fallback: string,
): string {
  const base = normalizeKeyBase(raw, fallback);
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  for (let n = 2; n < 100_000; n += 1) {
    const suffix = `-${n}`;
    const maxPrefix = KEY_MAX_LENGTH - suffix.length;
    const prefix =
      base.slice(0, maxPrefix).replace(/[-_]+$/g, '') || fallback;
    const candidate = `${prefix}${suffix}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
  throw new Error(`Unable to allocate unique bundle key for "${base}"`);
}

function sanitizeConnectorForBundle(
  connector: McpConnectorDto,
  warnings: PortabilityWarning[],
): PortableConnectorDeclaration {
  const sanitizedUrl = sanitizeConnectorUrl(connector.url);
  if (connector.url.trim().length > 0 && sanitizedUrl === '') {
    warnings.push({
      code: 'private_connector_url_blanked',
      message: `Connector "${connector.name}" uses a private or loopback URL that was blanked on export.`,
      entityType: 'connector',
      entityKey: connector.slug,
      entityName: connector.name,
    });
  }
  return {
    slug: connector.slug,
    name: connector.name,
    transport: connector.transport,
    authType: connector.authType,
    url: sanitizedUrl,
    approvalMode: connector.approvalMode,
  };
}

function buildRoutineTrigger(
  routine: RoutineRecord,
): PortableRoutine['trigger'] {
  if (routine.trigger.kind === 'webhook') {
    return { kind: 'webhook' };
  }
  if (routine.trigger.scheduleKind === 'cron') {
    return {
      kind: 'schedule',
      scheduleKind: 'cron',
      cron: routine.trigger.cron,
      timezone: routine.trigger.timezone,
    };
  }
  return {
    kind: 'schedule',
    scheduleKind: 'once',
    runAt: routine.trigger.runAt,
    timezone: routine.trigger.timezone,
  };
}

export function buildPortableBundle(
  snapshot: PortabilityWorkspaceSnapshot,
  options: BuildPortableBundleOptions,
): BuildPortableBundleResult {
  const warnings: PortabilityWarning[] = [];
  let omittedArchivedBots = 0;
  let omittedArchivedGroups = 0;
  let omittedArchivedGroupMembers = 0;
  let omittedEmptyGroups = 0;
  let omittedEmptyGroupRoutines = 0;

  let selectedBots: BotDto[];
  let selectedGroups: GroupDto[];

  if (options.scope === 'bot') {
    const target = snapshot.bots.find((b) => b.id === options.botId);
    if (!target) {
      throw new PortabilitySourceBotNotFoundError(options.botId ?? '');
    }
    if (target.archivedAt != null) {
      throw new PortabilityArchivedBotError(target.id);
    }
    selectedBots = [target];
    selectedGroups = [];
  } else {
    const archivedBots = snapshot.bots.filter((b) => b.archivedAt != null);
    omittedArchivedBots = archivedBots.length;
    if (omittedArchivedBots > 0) {
      warnings.push({
        code: 'archived_bots_omitted',
        message: `${omittedArchivedBots} archived Bot(s) were omitted from the workspace export.`,
      });
    }
    selectedBots = snapshot.bots.filter((b) => b.archivedAt == null);

    const archivedGroups = snapshot.groups.filter((g) => g.archivedAt != null);
    omittedArchivedGroups = archivedGroups.length;
    if (omittedArchivedGroups > 0) {
      warnings.push({
        code: 'archived_groups_omitted',
        message: `${omittedArchivedGroups} archived Group(s) were omitted from the workspace export.`,
      });
    }
    selectedGroups = snapshot.groups.filter((g) => g.archivedAt == null);
  }

  // Deterministic sort: default bot first, then name asc, then id asc
  const sortedBots = [...selectedBots].sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return compareByNameThenId(a, b);
  });

  const botKeyById = new Map<string, string>();
  const usedBotKeys = new Set<string>();
  for (const bot of sortedBots) {
    const key = allocateDeterministicKey(
      bot.isDefault ? 'default' : bot.name,
      usedBotKeys,
      'bot',
    );
    botKeyById.set(bot.id, key);
  }

  // Index skills, connectors, secrets
  const skillById = new Map(snapshot.skills.map((s) => [s.id, s]));
  const connectorById = new Map(snapshot.connectors.map((c) => [c.id, c]));
  const secretById = new Map(snapshot.secrets.map((s) => [s.id, s]));

  const includedSkillIds = new Set<string>();
  const includedConnectorIds = new Set<string>();
  const includedSecretIds = new Set<string>();

  if (options.scope === 'workspace') {
    for (const s of snapshot.skills) includedSkillIds.add(s.id);
    for (const c of snapshot.connectors) includedConnectorIds.add(c.id);
    for (const sec of snapshot.secrets) includedSecretIds.add(sec.id);
  } else {
    const singleBot = sortedBots[0]!;
    for (const id of singleBot.skillIds) {
      if (skillById.has(id)) includedSkillIds.add(id);
    }
    for (const id of singleBot.connectorIds ?? []) {
      if (connectorById.has(id)) includedConnectorIds.add(id);
    }
    for (const id of singleBot.secretIds) {
      if (secretById.has(id)) includedSecretIds.add(id);
    }
  }

  const portableSkills: PortableSkill[] = [...includedSkillIds]
    .map((id) => skillById.get(id)!)
    .sort((a, b) => compareStrings(a.slug, b.slug))
    .map((s) => ({
      slug: s.slug,
      name: s.name,
      description: s.description,
      content: s.content,
    }));

  const portableConnectors: PortableConnectorDeclaration[] = [
    ...includedConnectorIds,
  ]
    .map((id) => connectorById.get(id)!)
    .sort((a, b) => compareStrings(a.slug, b.slug))
    .map((c) => sanitizeConnectorForBundle(c, warnings));

  const portableSecrets: PortableSecretDeclaration[] = [...includedSecretIds]
    .map((id) => secretById.get(id)!)
    .sort((a, b) => compareStrings(a.name, b.name))
    .map((s) => ({
      name: s.name,
      description: s.description,
      targetScope: s.targetScope,
    }));

  const portableBots: PortableBot[] = sortedBots.map((bot) => {
    const skillSlugs = [
      ...new Set(
        bot.skillIds
          .map((id) => skillById.get(id)?.slug)
          .filter((slug): slug is string => slug !== undefined),
      ),
    ].sort(compareStrings);
    const connectorSlugs = [
      ...new Set(
        (bot.connectorIds ?? [])
          .map((id) => connectorById.get(id)?.slug)
          .filter((slug): slug is string => slug !== undefined),
      ),
    ].sort(compareStrings);
    const secretNames = [
      ...new Set(
        bot.secretIds
          .map((id) => secretById.get(id)?.name)
          .filter((name): name is string => name !== undefined),
      ),
    ].sort(compareStrings);

    return {
      key: botKeyById.get(bot.id)!,
      name: bot.name,
      description: bot.description,
      avatar: bot.avatar,
      systemPrompt: bot.systemPrompt,
      isDefault: bot.isDefault,
      executionEnabled: bot.executionEnabled,
      webSearchEnabled: bot.webSearchEnabled,
      targetPreference: bot.targetPreference,
      ...(bot.modelTier !== undefined ? { modelTier: bot.modelTier } : {}),
      ...(bot.maxSteps !== undefined ? { maxSteps: bot.maxSteps } : {}),
      ...(bot.maxSpendUsd !== undefined
        ? { maxSpendUsd: bot.maxSpendUsd }
        : {}),
      skillSlugs,
      connectorSlugs,
      secretNames,
    };
  });

  // Groups: filter archived members and skip zero-member groups
  const sortedGroups = [...selectedGroups].sort(compareByNameThenId);
  const groupKeyById = new Map<string, string>();
  const groupMemberKeysById = new Map<string, Set<string>>();
  const emptySkippedGroupIds = new Set<string>();
  const usedGroupKeys = new Set<string>();
  const portableGroups: PortableGroup[] = [];

  for (const group of sortedGroups) {
    const activeMemberKeys: string[] = [];
    const seenMemberKeys = new Set<string>();
    let filteredOut = 0;

    for (const memberId of group.memberBotIds) {
      const botKey = botKeyById.get(memberId);
      if (!botKey) {
        filteredOut += 1;
        continue;
      }
      if (!seenMemberKeys.has(botKey)) {
        seenMemberKeys.add(botKey);
        activeMemberKeys.push(botKey);
      }
    }

    if (filteredOut > 0) {
      omittedArchivedGroupMembers += filteredOut;
      warnings.push({
        code: 'archived_group_members_filtered',
        message: `Group "${group.name}" had ${filteredOut} archived or missing member(s) removed on export.`,
        entityType: 'group',
        entityName: group.name,
      });
    }

    if (activeMemberKeys.length === 0) {
      omittedEmptyGroups += 1;
      emptySkippedGroupIds.add(group.id);
      warnings.push({
        code: 'empty_group_omitted',
        message: `Group "${group.name}" was omitted because it has no active members remaining.`,
        entityType: 'group',
        entityName: group.name,
      });
      continue;
    }

    const groupKey = allocateDeterministicKey(
      group.name,
      usedGroupKeys,
      'group',
    );
    groupKeyById.set(group.id, groupKey);
    groupMemberKeysById.set(group.id, seenMemberKeys);
    portableGroups.push({
      key: groupKey,
      name: group.name,
      description: group.description,
      memberBots: activeMemberKeys,
    });
  }

  // Routines
  const projectedRoutines: Array<{
    readonly routine: PortableRoutine;
    readonly sourceId: string;
  }> = [];

  for (const routine of snapshot.routines) {
    if (routine.deletedAt != null) continue;

    if (routine.target.type === 'bot') {
      const targetKey = botKeyById.get(routine.target.id);
      if (!targetKey) continue;
      projectedRoutines.push({
        sourceId: routine.id,
        routine: {
          name: routine.name,
          prompt: routine.prompt,
          target: { type: 'bot', key: targetKey },
          trigger: buildRoutineTrigger(routine),
          ...(routine.modelTier !== undefined
            ? { modelTier: routine.modelTier }
            : {}),
          ...(routine.maxSteps !== undefined
            ? { maxSteps: routine.maxSteps }
            : {}),
          ...(routine.maxSpendUsd !== undefined
            ? { maxSpendUsd: routine.maxSpendUsd }
            : {}),
        },
      });
    } else {
      if (emptySkippedGroupIds.has(routine.target.id)) {
        omittedEmptyGroupRoutines += 1;
        warnings.push({
          code: 'empty_group_routines_omitted',
          message: `Routine "${routine.name}" was omitted because its target Group has no active members.`,
          entityType: 'routine',
          entityName: routine.name,
        });
        continue;
      }
      const targetKey = groupKeyById.get(routine.target.id);
      if (!targetKey) continue;
      const memberKeys = groupMemberKeysById.get(routine.target.id)!;
      const mentionBotKeys = [
        ...new Set(
          (routine.target.mentionBotIds ?? [])
            .map((id) => botKeyById.get(id))
            .filter(
              (key): key is string => key !== undefined && memberKeys.has(key),
            ),
        ),
      ].sort(compareStrings);

      projectedRoutines.push({
        sourceId: routine.id,
        routine: {
          name: routine.name,
          prompt: routine.prompt,
          target: {
            type: 'group',
            key: targetKey,
            ...(mentionBotKeys.length > 0 ? { mentionBotKeys } : {}),
          },
          trigger: buildRoutineTrigger(routine),
          ...(routine.modelTier !== undefined
            ? { modelTier: routine.modelTier }
            : {}),
          ...(routine.maxSteps !== undefined
            ? { maxSteps: routine.maxSteps }
            : {}),
          ...(routine.maxSpendUsd !== undefined
            ? { maxSpendUsd: routine.maxSpendUsd }
            : {}),
        },
      });
    }
  }

  projectedRoutines.sort((a, b) => {
    const typeCmp = compareStrings(
      a.routine.target.type,
      b.routine.target.type,
    );
    if (typeCmp !== 0) return typeCmp;
    const keyCmp = compareStrings(a.routine.target.key, b.routine.target.key);
    if (keyCmp !== 0) return keyCmp;
    return compareByNameThenId(
      { name: a.routine.name, id: a.sourceId },
      { name: b.routine.name, id: b.sourceId },
    );
  });

  const bundle: PortableBundleV1 = {
    schemaVersion: PORTABILITY_SCHEMA_VERSION,
    scope: options.scope,
    bots: portableBots,
    skills: portableSkills,
    groups: portableGroups,
    routines: projectedRoutines.map((r) => r.routine),
    connectors: portableConnectors,
    secrets: portableSecrets,
  };

  const yamlText = serializePortableBundleYaml(bundle);
  const byteSize = getUtf8ByteLength(yamlText);
  const safetyFindings = scanPortableBundle(bundle);
  const limitErrors = collectBundleLimitErrors(bundle, byteSize);
  const blocked =
    hasBlockingPortabilityFindings(safetyFindings) || limitErrors.length > 0;

  const omitted: ExportPreviewOmitted = {
    archivedBots: omittedArchivedBots,
    archivedGroups: omittedArchivedGroups,
    archivedGroupMembers: omittedArchivedGroupMembers,
    emptyGroups: omittedEmptyGroups,
    emptyGroupRoutines: omittedEmptyGroupRoutines,
  };

  const filename =
    options.scope === 'workspace'
      ? 'bots-workspace.yaml'
      : `bot-${portableBots[0]!.key}.yaml`;

  const preview: ExportPreviewResult = {
    schemaVersion: PORTABILITY_SCHEMA_VERSION,
    scope: options.scope,
    filename,
    byteSize,
    maxBytes: PORTABILITY_MAX_BUNDLE_BYTES,
    blocked,
    counts: {
      bots: bundle.bots.length,
      skills: bundle.skills.length,
      groups: bundle.groups.length,
      routines: bundle.routines.length,
      connectors: bundle.connectors.length,
      secrets: bundle.secrets.length,
    },
    omitted,
    safetyFindings,
    limitErrors,
    warnings,
  };

  return {
    bundle,
    yamlText,
    preview,
  };
}

import {
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  PORTABILITY_SCHEMA_VERSION,
  type BotDto,
  type GroupDto,
  type ImportBotPlanItem,
  type ImportConnectorChecklistItem,
  type ImportGroupPlanItem,
  type ImportMode,
  type ImportPreviewResult,
  type ImportSecretChecklistItem,
  type ImportSkillPlanItem,
  type ImportValidationError,
  type ImportWebhookChecklistItem,
  type PortabilityLimitError,
  type PortabilityScope,
  type PortabilityWarning,
  type PortableBundleV1,
  type SkillDto,
} from '@bots/protocol';
import { deduplicateSkillSlug } from '../repositories/listing-types.js';
import {
  hasBlockingPortabilityFindings,
  scanPortableBundle,
} from './bundle-safety.js';
import { planImportedRoutines } from './import-routine-planner.js';
import type {
  ImportPlan,
  PlannedBotOp,
  PlannedGroupOp,
  PlannedSkillOp,
  PortabilityWorkspaceSnapshot,
} from './types.js';

const ENTITY_NAME_MAX_LENGTH = 100;

export function getRecommendedImportMode(scope: PortabilityScope): ImportMode {
  return scope === 'bot' ? 'clone' : 'merge';
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function allocateUniqueName(
  rawName: string,
  takenNormalized: Set<string>,
  fallback: string,
): { readonly targetName: string; readonly renamed: boolean } {
  const trimmed = rawName.trim() || fallback;
  const clampedBase = trimmed.slice(0, ENTITY_NAME_MAX_LENGTH);
  const baseKey = normalizeName(clampedBase);
  if (!takenNormalized.has(baseKey)) {
    takenNormalized.add(baseKey);
    return { targetName: clampedBase, renamed: clampedBase !== trimmed };
  }

  for (let n = 1; n < 100_000; n += 1) {
    const suffix = n === 1 ? ' (Copy)' : ` (Copy ${n})`;
    const maxPrefixLen = ENTITY_NAME_MAX_LENGTH - suffix.length;
    const prefix = clampedBase.slice(0, maxPrefixLen).trimEnd() || fallback;
    const candidate = `${prefix}${suffix}`;
    const candidateKey = normalizeName(candidate);
    if (!takenNormalized.has(candidateKey)) {
      takenNormalized.add(candidateKey);
      return { targetName: candidate, renamed: true };
    }
  }
  throw new Error(`Unable to allocate unique name for "${trimmed}"`);
}

function indexByNormalizedName<T extends { readonly name: string }>(
  items: readonly T[],
): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = normalizeName(item.name);
    const list = map.get(key);
    if (list) {
      list.push(item);
    } else {
      map.set(key, [item]);
    }
  }
  return map;
}

export function buildImportPlan(
  snapshot: PortabilityWorkspaceSnapshot,
  bundle: PortableBundleV1,
  mode: ImportMode,
  now: Date = new Date(),
  byteSize = 0,
): ImportPlan {
  const warnings: PortabilityWarning[] = [];
  const limitErrors: PortabilityLimitError[] = [];
  const validationErrors: ImportValidationError[] = [];
  const webhookChecklist: ImportWebhookChecklistItem[] = [];

  const activeBots = snapshot.bots.filter((b) => b.archivedAt == null);
  const activeGroups = snapshot.groups.filter((g) => g.archivedAt == null);
  const activeSkills = snapshot.skills;
  const activeRoutines = snapshot.routines.filter((r) => r.deletedAt == null);

  const activeSkillBySlug = new Map<string, SkillDto>(
    activeSkills.map((s) => [s.slug, s]),
  );
  const activeSkillById = new Map<string, SkillDto>(
    activeSkills.map((s) => [s.id, s]),
  );
  const takenSkillSlugs = new Set<string>(activeSkills.map((s) => s.slug));

  // 1. Plan Skills
  const skillOps: PlannedSkillOp[] = [];
  const targetSlugBySourceSlug = new Map<string, string>();
  const modifiedExistingSkillIds = new Set<string>();
  let skillsCreated = 0;
  let skillsUpdated = 0;

  for (const skill of bundle.skills) {
    if (mode === 'merge') {
      const existing = activeSkillBySlug.get(skill.slug);
      if (existing) {
        const modifiedInPlace =
          existing.name !== skill.name ||
          existing.description !== skill.description ||
          existing.content !== skill.content;
        if (modifiedInPlace) {
          modifiedExistingSkillIds.add(existing.id);
        }
        skillsUpdated += 1;
        targetSlugBySourceSlug.set(skill.slug, existing.slug);
        const planItem: ImportSkillPlanItem = {
          action: 'update',
          sourceSlug: skill.slug,
          targetSlug: existing.slug,
          name: skill.name,
          existingSkillId: existing.id,
          renamed: false,
        };
        skillOps.push({ planItem, source: skill, modifiedInPlace });
        continue;
      }
    }

    const targetSlug =
      mode === 'clone'
        ? deduplicateSkillSlug(skill.slug, takenSkillSlugs)
        : skill.slug;
    takenSkillSlugs.add(targetSlug);
    skillsCreated += 1;
    targetSlugBySourceSlug.set(skill.slug, targetSlug);
    const planItem: ImportSkillPlanItem = {
      action: 'create',
      sourceSlug: skill.slug,
      targetSlug,
      name: skill.name,
      renamed: targetSlug !== skill.slug,
    };
    skillOps.push({ planItem, source: skill, modifiedInPlace: false });
  }

  const resultingSkillCount = activeSkills.length + skillsCreated;
  if (resultingSkillCount > MAX_SKILLS_PER_USER) {
    limitErrors.push({
      code: 'max_skills_per_user',
      message: `Importing ${skillsCreated} new skill(s) would result in ${resultingSkillCount} total skills, exceeding the ${MAX_SKILLS_PER_USER}-skill limit.`,
      actual: resultingSkillCount,
      limit: MAX_SKILLS_PER_USER,
      unit: 'count',
    });
  }

  // 2. Plan Bots
  const defaultBot = activeBots.find((b) => b.isDefault) ?? null;
  const derivedActiveBotsByName = indexByNormalizedName(
    activeBots.filter((b) => !b.isDefault),
  );
  const takenBotNames = new Set<string>(
    activeBots.map((b) => normalizeName(b.name)),
  );
  const matchedExistingBotIds = new Set<string>();
  const plannedBotByKey = new Map<string, PlannedBotOp>();
  const botOps: PlannedBotOp[] = [];
  let botsCreated = 0;
  let botsUpdated = 0;

  for (const bot of bundle.bots) {
    const trimmedSourceName = bot.name.trim();
    const desiredSkillSlugs = bot.skillSlugs.map(
      (slug) => targetSlugBySourceSlug.get(slug) ?? slug,
    );

    if (desiredSkillSlugs.length > MAX_SKILLS_PER_BOT) {
      limitErrors.push({
        code: 'max_skills_per_bot',
        message: `Bot "${trimmedSourceName}" mounts ${desiredSkillSlugs.length} skills, exceeding the ${MAX_SKILLS_PER_BOT}-skill limit.`,
        entityType: 'bot',
        entityKey: bot.key,
        entityName: trimmedSourceName,
        actual: desiredSkillSlugs.length,
        limit: MAX_SKILLS_PER_BOT,
        unit: 'count',
      });
    }

    let matchedBot: BotDto | null = null;
    let ambiguousFallback = false;

    if (mode === 'merge') {
      if (bot.isDefault) {
        if (defaultBot && !matchedExistingBotIds.has(defaultBot.id)) {
          matchedBot = defaultBot;
        }
      } else {
        const candidates = (
          derivedActiveBotsByName.get(normalizeName(trimmedSourceName)) ?? []
        ).filter((b) => !matchedExistingBotIds.has(b.id));
        if (candidates.length === 1) {
          matchedBot = candidates[0]!;
        } else if (candidates.length >= 2) {
          ambiguousFallback = true;
          warnings.push({
            code: 'ambiguous_match',
            message: `Multiple active Bots share the name "${trimmedSourceName}"; creating a new Bot instead of merging.`,
            entityType: 'bot',
            entityKey: bot.key,
            entityName: trimmedSourceName,
          });
        }
      }
    }

    if (matchedBot) {
      matchedExistingBotIds.add(matchedBot.id);
      botsUpdated += 1;
      const existingSkillSlugs = matchedBot.skillIds
        .map((id) => activeSkillById.get(id)?.slug)
        .filter((slug): slug is string => slug !== undefined);
      const existingSet = new Set(existingSkillSlugs);
      const desiredSet = new Set(desiredSkillSlugs);
      const addedSkills = desiredSkillSlugs.filter((s) => !existingSet.has(s));
      const unmountedSkills = existingSkillSlugs
        .filter((s) => !desiredSet.has(s))
        .sort();
      const keptSkills = desiredSkillSlugs.filter((s) => existingSet.has(s));

      const planItem: ImportBotPlanItem = {
        action: 'update',
        bundleKey: bot.key,
        sourceName: trimmedSourceName,
        targetName: trimmedSourceName,
        existingBotId: matchedBot.id,
        isDefault: matchedBot.isDefault,
        renamed: false,
        ambiguousFallback: false,
        addedSkills,
        unmountedSkills,
        keptSkills,
        preservedConnectorsCount: matchedBot.connectorIds?.length ?? 0,
        preservedSecretsCount: matchedBot.secretIds.length,
      };
      const op: PlannedBotOp = {
        planItem,
        source: bot,
        desiredSkillSlugs,
        modelTier: bot.modelTier ?? null,
        maxSteps: bot.maxSteps ?? null,
        maxSpendUsd: bot.maxSpendUsd ?? null,
      };
      botOps.push(op);
      plannedBotByKey.set(bot.key, op);
    } else {
      botsCreated += 1;
      const { targetName, renamed } = allocateUniqueName(
        trimmedSourceName,
        takenBotNames,
        'Bot',
      );
      const planItem: ImportBotPlanItem = {
        action: 'create',
        bundleKey: bot.key,
        sourceName: trimmedSourceName,
        targetName,
        isDefault: false,
        renamed,
        ambiguousFallback,
        addedSkills: [...desiredSkillSlugs],
        unmountedSkills: [],
        keptSkills: [],
        preservedConnectorsCount: 0,
        preservedSecretsCount: 0,
      };
      const op: PlannedBotOp = {
        planItem,
        source: bot,
        desiredSkillSlugs,
        modelTier: bot.modelTier ?? null,
        maxSteps: bot.maxSteps ?? null,
        maxSpendUsd: bot.maxSpendUsd ?? null,
      };
      botOps.push(op);
      plannedBotByKey.set(bot.key, op);
    }
  }

  // 3. Plan Groups
  const botNameById = new Map<string, string>(
    snapshot.bots.map((b) => [b.id, b.name]),
  );
  for (const op of botOps) {
    if (op.planItem.existingBotId) {
      botNameById.set(op.planItem.existingBotId, op.planItem.targetName);
    }
  }

  const activeGroupsByName = indexByNormalizedName(activeGroups);
  const takenGroupNames = new Set<string>(
    activeGroups.map((g) => normalizeName(g.name)),
  );
  const matchedExistingGroupIds = new Set<string>();
  const plannedGroupByKey = new Map<string, PlannedGroupOp>();
  const groupOps: PlannedGroupOp[] = [];
  let groupsCreated = 0;
  let groupsUpdated = 0;

  for (const group of bundle.groups) {
    const trimmedSourceName = group.name.trim();
    const resolvedMembers = group.memberBots
      .map((key) => plannedBotByKey.get(key))
      .filter((op): op is PlannedBotOp => op !== undefined);

    let matchedGroup: GroupDto | null = null;
    let ambiguousFallback = false;

    if (mode === 'merge') {
      const candidates = (
        activeGroupsByName.get(normalizeName(trimmedSourceName)) ?? []
      ).filter((g) => !matchedExistingGroupIds.has(g.id));
      if (candidates.length === 1) {
        matchedGroup = candidates[0]!;
      } else if (candidates.length >= 2) {
        ambiguousFallback = true;
        warnings.push({
          code: 'ambiguous_match',
          message: `Multiple active Groups share the name "${trimmedSourceName}"; creating a new Group instead of merging.`,
          entityType: 'group',
          entityKey: group.key,
          entityName: trimmedSourceName,
        });
      }
    }

    if (matchedGroup) {
      matchedExistingGroupIds.add(matchedGroup.id);
      groupsUpdated += 1;
      const existingMemberIds = new Set(matchedGroup.memberBotIds);
      const desiredExistingIds = new Set(
        resolvedMembers
          .map((m) => m.planItem.existingBotId)
          .filter((id): id is string => id !== undefined),
      );
      const addedMembers = resolvedMembers
        .filter(
          (m) =>
            !m.planItem.existingBotId ||
            !existingMemberIds.has(m.planItem.existingBotId),
        )
        .map((m) => m.planItem.targetName);
      const removedMembers = matchedGroup.memberBotIds
        .filter((id) => !desiredExistingIds.has(id))
        .map((id) => botNameById.get(id) ?? id);

      const planItem: ImportGroupPlanItem = {
        action: 'update',
        bundleKey: group.key,
        sourceName: trimmedSourceName,
        targetName: trimmedSourceName,
        existingGroupId: matchedGroup.id,
        renamed: false,
        ambiguousFallback: false,
        addedMembers,
        removedMembers,
      };
      const op: PlannedGroupOp = {
        planItem,
        source: group,
        memberBotKeys: [...group.memberBots],
      };
      groupOps.push(op);
      plannedGroupByKey.set(group.key, op);
    } else {
      groupsCreated += 1;
      const { targetName, renamed } = allocateUniqueName(
        trimmedSourceName,
        takenGroupNames,
        'Group',
      );
      const planItem: ImportGroupPlanItem = {
        action: 'create',
        bundleKey: group.key,
        sourceName: trimmedSourceName,
        targetName,
        renamed,
        ambiguousFallback,
        addedMembers: resolvedMembers.map((m) => m.planItem.targetName),
        removedMembers: [],
      };
      const op: PlannedGroupOp = {
        planItem,
        source: group,
        memberBotKeys: [...group.memberBots],
      };
      groupOps.push(op);
      plannedGroupByKey.set(group.key, op);
    }
  }

  // 4. Plan Routines
  const { routineOps, routinesCreated, routinesUpdated } = planImportedRoutines(
    {
      bundleRoutines: bundle.routines,
      activeRoutines,
      plannedBotByKey,
      plannedGroupByKey,
      mode,
      now,
      validationErrors,
      warnings,
      webhookChecklist,
    },
  );

  // 5. Connector & Secret Checklists (zero auto-mount)
  const existingConnectorSlugs = new Set(snapshot.connectors.map((c) => c.slug));
  const existingSecretNames = new Set(snapshot.secrets.map((s) => s.name));

  const connectors: ImportConnectorChecklistItem[] = bundle.connectors.map(
    (connector) => ({
      slug: connector.slug,
      name: connector.name,
      transport: connector.transport,
      authType: connector.authType,
      url: connector.url,
      status: existingConnectorSlugs.has(connector.slug)
        ? 'existing'
        : 'missing',
      referencedByBots: botOps
        .filter((op) => op.source.connectorSlugs.includes(connector.slug))
        .map((op) => op.planItem.targetName),
    }),
  );

  const secrets: ImportSecretChecklistItem[] = bundle.secrets.map((secret) => ({
    name: secret.name,
    description: secret.description,
    targetScope: secret.targetScope,
    status: existingSecretNames.has(secret.name) ? 'existing' : 'missing',
    referencedByBots: botOps
      .filter((op) => op.source.secretNames.includes(secret.name))
      .map((op) => op.planItem.targetName),
  }));

  // 6. Compute affectedBotIdsForLeaseRelease (updated bots + active bots mounting modified skills)
  const affectedBotIdSet = new Set<string>();
  for (const op of botOps) {
    if (op.planItem.action === 'update' && op.planItem.existingBotId) {
      affectedBotIdSet.add(op.planItem.existingBotId);
    }
  }
  if (modifiedExistingSkillIds.size > 0) {
    for (const bot of activeBots) {
      if (bot.skillIds.some((id) => modifiedExistingSkillIds.has(id))) {
        affectedBotIdSet.add(bot.id);
      }
    }
  }
  const affectedBotIdsForLeaseRelease = [...affectedBotIdSet].sort();

  // 7. Safety scan and preview assembly
  const safetyFindings = scanPortableBundle(bundle);
  const blocked =
    hasBlockingPortabilityFindings(safetyFindings) ||
    limitErrors.length > 0 ||
    validationErrors.length > 0;

  const preview: ImportPreviewResult = {
    schemaVersion: PORTABILITY_SCHEMA_VERSION,
    scope: bundle.scope,
    mode,
    recommendedMode: getRecommendedImportMode(bundle.scope),
    byteSize,
    blocked,
    counts: {
      botsCreated,
      botsUpdated,
      skillsCreated,
      skillsUpdated,
      groupsCreated,
      groupsUpdated,
      routinesCreated,
      routinesUpdated,
    },
    skills: skillOps.map((op) => op.planItem),
    bots: botOps.map((op) => op.planItem),
    groups: groupOps.map((op) => op.planItem),
    routines: routineOps.map((op) => op.planItem),
    connectors,
    secrets,
    webhookChecklist,
    safetyFindings,
    limitErrors,
    validationErrors,
    warnings,
  };

  return {
    mode,
    preview,
    skillOps,
    botOps,
    groupOps,
    routineOps,
    affectedBotIdsForLeaseRelease,
  };
}

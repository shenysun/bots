import { randomUUID } from 'node:crypto';
import {
  SKILL_SLUG_MAX_LENGTH,
  SKILL_SLUG_PATTERN,
  type SkillDto,
  type SkillSafetyFinding,
} from '@bots/protocol';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import {
  formatSafetyBlockedErrorMessage,
  scanSkillFields,
  type SkillFieldScanInput,
} from './skill-secret-guard.js';

export class MissingMountedBotsError extends Error {
  readonly missingBotIds: readonly string[];

  constructor(missingBotIds: readonly string[]) {
    super(`Bot not found: ${missingBotIds.join(', ')}`);
    this.name = 'MissingMountedBotsError';
    this.missingBotIds = missingBotIds;
  }
}

export class SkillSecretBlockedError extends Error {
  readonly findings: readonly SkillSafetyFinding[];

  constructor(findings: readonly SkillSafetyFinding[]) {
    super(formatSafetyBlockedErrorMessage('Skill', findings));
    this.name = 'SkillSecretBlockedError';
    this.findings = findings;
  }
}

export function normalizeSkillSlugBase(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SKILL_SLUG_MAX_LENGTH)
    .replace(/-+$/g, '');
  if (ascii.length > 0 && SKILL_SLUG_PATTERN.test(ascii)) {
    return ascii;
  }
  return `skill-${randomUUID().slice(0, 8)}`;
}

export async function deriveUniqueSkillSlug(
  name: string,
  userId: string,
  repository: Pick<BotsRepository, 'listSkillsByUserId'>,
): Promise<string> {
  const base = normalizeSkillSlugBase(name);
  const existing = await repository.listSkillsByUserId(userId);
  const usedSlugs = new Set(existing.map((s) => s.slug));
  if (!usedSlugs.has(base)) {
    return base;
  }
  for (let suffix = 2; suffix <= 999; suffix += 1) {
    const suffixStr = `-${suffix}`;
    const trimmedBase = base
      .slice(0, SKILL_SLUG_MAX_LENGTH - suffixStr.length)
      .replace(/-+$/g, '');
    const candidate = `${trimmedBase || 'skill'}${suffixStr}`;
    if (!usedSlugs.has(candidate) && SKILL_SLUG_PATTERN.test(candidate)) {
      return candidate;
    }
  }
  return `skill-${randomUUID().slice(0, 8)}`;
}

export async function assertOwnedMountBotIds(
  userId: string,
  mountBotIds: readonly string[],
  repository: Pick<BotsRepository, 'listBotsByUserId'>,
): Promise<string[]> {
  const uniqueBotIds = Array.from(new Set(mountBotIds));
  if (uniqueBotIds.length === 0) {
    return uniqueBotIds;
  }
  const ownedBots = await repository.listBotsByUserId(userId);
  const ownedBotIds = new Set(ownedBots.map((b) => b.id));
  const missingBotIds = uniqueBotIds.filter((id) => !ownedBotIds.has(id));
  if (missingBotIds.length > 0) {
    throw new MissingMountedBotsError(missingBotIds);
  }
  return uniqueBotIds;
}

export function assertNoBlockedSkillSecrets(
  fields: SkillFieldScanInput,
): void {
  const { blocking } = scanSkillFields(fields);
  if (blocking.length > 0) {
    throw new SkillSecretBlockedError(blocking);
  }
}

export interface CreateSkillMutationInput {
  readonly userId: string;
  readonly name: string;
  readonly slug?: string;
  readonly description: string;
  readonly content: string;
  readonly mountBotIds: readonly string[];
}

export async function createSkillWithGuard(
  input: CreateSkillMutationInput,
  repository: BotsRepository,
): Promise<SkillDto> {
  assertNoBlockedSkillSecrets({
    name: input.name,
    description: input.description,
    content: input.content,
  });
  const uniqueMountBotIds = await assertOwnedMountBotIds(
    input.userId,
    input.mountBotIds,
    repository,
  );
  const slug =
    input.slug ??
    (await deriveUniqueSkillSlug(input.name, input.userId, repository));

  return repository.createSkill({
    userId: input.userId,
    name: input.name,
    slug,
    description: input.description,
    content: input.content,
    mountBotIds: uniqueMountBotIds,
  });
}

export interface BroadcastSkillMutationOptions {
  readonly userId: string;
  readonly repository: Pick<
    BotsRepository,
    'listSkillsByUserId' | 'listBotsByUserId'
  >;
  readonly registry: WsConnectionRegistry;
  readonly affectedBotIds: readonly string[];
  readonly broadcastBots: boolean;
  readonly botsFirst?: boolean;
  readonly releaseBotLease?: (botId: string) => Promise<void> | void;
  readonly onAfterLeaseRelease?: () => void;
}

export async function broadcastSkillMutation(
  options: BroadcastSkillMutationOptions,
): Promise<void> {
  // State-before-Broadcast: release affected Bot leases before emitting events.
  const uniqueBotIds = Array.from(new Set(options.affectedBotIds));
  if (uniqueBotIds.length > 0 && options.releaseBotLease) {
    for (const botId of uniqueBotIds) {
      await options.releaseBotLease(botId);
    }
  }
  options.onAfterLeaseRelease?.();

  const [skills, bots] = await Promise.all([
    options.repository.listSkillsByUserId(options.userId),
    options.broadcastBots
      ? options.repository.listBotsByUserId(options.userId)
      : Promise.resolve(null),
  ]);

  if (bots && options.botsFirst) {
    options.registry.broadcastToUser(options.userId, 'bots.updated', { bots });
    options.registry.broadcastToUser(options.userId, 'skills.updated', {
      skills,
    });
    return;
  }
  options.registry.broadcastToUser(options.userId, 'skills.updated', {
    skills,
  });
  if (bots) {
    options.registry.broadcastToUser(options.userId, 'bots.updated', { bots });
  }
}

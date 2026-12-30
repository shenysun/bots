import {
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS,
  PORTABILITY_MAX_BUNDLE_BYTES,
  PORTABILITY_MAX_GROUP_MEMBERS,
  PORTABILITY_MAX_ROUTINE_MENTIONS,
  PORTABILITY_MAX_ROUTINE_PROMPT_CHARS,
  SKILL_CONTENT_MAX_BYTES,
  getUtf8ByteLength,
  type PortabilityLimitError,
  type PortabilitySafetyEntityType,
  type PortabilitySafetyFinding,
  type PortableBundleV1,
} from '@bots/protocol';
import {
  formatSafetyBlockedErrorMessage,
  scanTextForSafetyFindings,
} from '../skills/skill-secret-guard.js';

export class PortabilitySecretBlockedError extends Error {
  readonly findings: readonly PortabilitySafetyFinding[];

  constructor(findings: readonly PortabilitySafetyFinding[]) {
    super(formatSafetyBlockedErrorMessage('Workspace Bundle', findings));
    this.name = 'PortabilitySecretBlockedError';
    this.findings = findings.map((f) => ({ ...f }));
  }
}

function appendFieldFindings(
  out: PortabilitySafetyFinding[],
  text: string,
  meta: {
    readonly entityType: PortabilitySafetyEntityType;
    readonly entityKey: string;
    readonly entityName: string;
    readonly field: string;
  },
): void {
  if (text.length === 0) return;
  const matches = scanTextForSafetyFindings(text);
  for (const match of matches) {
    out.push({
      kind: match.kind,
      severity: match.severity,
      entityType: meta.entityType,
      entityKey: meta.entityKey,
      entityName: meta.entityName,
      field: meta.field,
      count: match.count,
      hint: match.hint,
    });
  }
}

export function scanPortableBundle(
  bundle: PortableBundleV1,
): PortabilitySafetyFinding[] {
  const findings: PortabilitySafetyFinding[] = [];

  for (const bot of bundle.bots) {
    const base = {
      entityType: 'bot' as const,
      entityKey: bot.key,
      entityName: bot.name,
    };
    appendFieldFindings(findings, bot.name, { ...base, field: 'name' });
    appendFieldFindings(findings, bot.description, {
      ...base,
      field: 'description',
    });
    appendFieldFindings(findings, bot.systemPrompt, {
      ...base,
      field: 'systemPrompt',
    });
  }

  for (const skill of bundle.skills) {
    const base = {
      entityType: 'skill' as const,
      entityKey: skill.slug,
      entityName: skill.name,
    };
    appendFieldFindings(findings, skill.name, { ...base, field: 'name' });
    appendFieldFindings(findings, skill.description, {
      ...base,
      field: 'description',
    });
    appendFieldFindings(findings, skill.content, { ...base, field: 'content' });
  }

  for (const group of bundle.groups) {
    const base = {
      entityType: 'group' as const,
      entityKey: group.key,
      entityName: group.name,
    };
    appendFieldFindings(findings, group.name, { ...base, field: 'name' });
    appendFieldFindings(findings, group.description, {
      ...base,
      field: 'description',
    });
  }

  for (const routine of bundle.routines) {
    const base = {
      entityType: 'routine' as const,
      entityKey: routine.name,
      entityName: routine.name,
    };
    appendFieldFindings(findings, routine.name, { ...base, field: 'name' });
    appendFieldFindings(findings, routine.prompt, { ...base, field: 'prompt' });
  }

  return findings;
}

export function hasBlockingPortabilityFindings(
  findings: readonly PortabilitySafetyFinding[],
): boolean {
  return findings.some((f) => f.severity === 'block');
}

export function assertPortableBundleSafe(
  bundle: PortableBundleV1,
): PortabilitySafetyFinding[] {
  const findings = scanPortableBundle(bundle);
  const blocking = findings.filter((f) => f.severity === 'block');
  if (blocking.length > 0) {
    throw new PortabilitySecretBlockedError(blocking);
  }
  return findings;
}

export function collectBundleLimitErrors(
  bundle: PortableBundleV1,
  byteSize: number,
): PortabilityLimitError[] {
  const errors: PortabilityLimitError[] = [];

  if (bundle.skills.length > MAX_SKILLS_PER_USER) {
    errors.push({
      code: 'max_skills_per_user',
      message: `Export contains ${bundle.skills.length} skills, exceeding the ${MAX_SKILLS_PER_USER}-skill limit.`,
      actual: bundle.skills.length,
      limit: MAX_SKILLS_PER_USER,
      unit: 'count',
    });
  }

  for (const bot of bundle.bots) {
    if (bot.systemPrompt.length > PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS) {
      errors.push({
        code: 'bot_system_prompt_too_long',
        message: `Bot "${bot.name}" systemPrompt has ${bot.systemPrompt.length} characters, exceeding the ${PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS}-character limit.`,
        entityType: 'bot',
        entityKey: bot.key,
        entityName: bot.name,
        actual: bot.systemPrompt.length,
        limit: PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS,
        unit: 'chars',
      });
    }
    if (bot.skillSlugs.length > MAX_SKILLS_PER_BOT) {
      errors.push({
        code: 'max_skills_per_bot',
        message: `Bot "${bot.name}" mounts ${bot.skillSlugs.length} skills, exceeding the ${MAX_SKILLS_PER_BOT}-skill limit.`,
        entityType: 'bot',
        entityKey: bot.key,
        entityName: bot.name,
        actual: bot.skillSlugs.length,
        limit: MAX_SKILLS_PER_BOT,
        unit: 'count',
      });
    }
  }

  for (const skill of bundle.skills) {
    const contentBytes = getUtf8ByteLength(skill.content);
    if (contentBytes > SKILL_CONTENT_MAX_BYTES) {
      errors.push({
        code: 'skill_content_too_large',
        message: `Skill "${skill.name}" content is ${contentBytes} bytes, exceeding the ${SKILL_CONTENT_MAX_BYTES}-byte limit.`,
        entityType: 'skill',
        entityKey: skill.slug,
        entityName: skill.name,
        actual: contentBytes,
        limit: SKILL_CONTENT_MAX_BYTES,
        unit: 'bytes',
      });
    }
  }

  for (const group of bundle.groups) {
    if (group.memberBots.length > PORTABILITY_MAX_GROUP_MEMBERS) {
      errors.push({
        code: 'group_members_exceeded',
        message: `Group "${group.name}" has ${group.memberBots.length} members, exceeding the ${PORTABILITY_MAX_GROUP_MEMBERS}-member limit.`,
        entityType: 'group',
        entityKey: group.key,
        entityName: group.name,
        actual: group.memberBots.length,
        limit: PORTABILITY_MAX_GROUP_MEMBERS,
        unit: 'count',
      });
    }
  }

  for (const routine of bundle.routines) {
    if (routine.prompt.length > PORTABILITY_MAX_ROUTINE_PROMPT_CHARS) {
      errors.push({
        code: 'routine_prompt_too_long',
        message: `Routine "${routine.name}" prompt has ${routine.prompt.length} characters, exceeding the ${PORTABILITY_MAX_ROUTINE_PROMPT_CHARS}-character limit.`,
        entityType: 'routine',
        entityKey: routine.name,
        entityName: routine.name,
        actual: routine.prompt.length,
        limit: PORTABILITY_MAX_ROUTINE_PROMPT_CHARS,
        unit: 'chars',
      });
    }
    if (
      routine.target.type === 'group' &&
      (routine.target.mentionBotKeys?.length ?? 0) >
        PORTABILITY_MAX_ROUTINE_MENTIONS
    ) {
      const actual = routine.target.mentionBotKeys?.length ?? 0;
      errors.push({
        code: 'routine_mentions_exceeded',
        message: `Routine "${routine.name}" mentions ${actual} bots, exceeding the ${PORTABILITY_MAX_ROUTINE_MENTIONS}-mention limit.`,
        entityType: 'routine',
        entityKey: routine.name,
        entityName: routine.name,
        actual,
        limit: PORTABILITY_MAX_ROUTINE_MENTIONS,
        unit: 'count',
      });
    }
  }

  if (byteSize > PORTABILITY_MAX_BUNDLE_BYTES) {
    errors.push({
      code: 'bundle_too_large',
      message: `Exported bundle is ${byteSize} bytes, exceeding the ${PORTABILITY_MAX_BUNDLE_BYTES}-byte (6 MiB) limit by ${byteSize - PORTABILITY_MAX_BUNDLE_BYTES} bytes.`,
      actual: byteSize,
      limit: PORTABILITY_MAX_BUNDLE_BYTES,
      unit: 'bytes',
      ...(bundle.scope === 'workspace'
        ? {
            guidance:
              'Export individual Bots from their Profile Drawer to stay within the 6 MiB bundle limit.',
          }
        : {}),
    });
  }

  return errors;
}

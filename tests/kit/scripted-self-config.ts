import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { InferenceRunRequest } from '@bots/server/testing';

export type SkillMountTarget =
  | { readonly kind: 'self' }
  | { readonly kind: 'none' }
  | { readonly kind: 'names'; readonly botNames: readonly string[] };

export type ParsedSkillDirective =
  | {
      readonly kind: 'skill-create';
      readonly name: string;
      readonly description: string;
      readonly content: string;
      readonly mountTarget: SkillMountTarget;
    }
  | {
      readonly kind: 'skill-update';
      readonly slug: string;
      readonly newContent: string;
    }
  | {
      readonly kind: 'skill-mount';
      readonly botTarget: string;
      readonly skillSlugs: readonly string[];
    }
  | {
      readonly kind: 'skill-probe';
    };

const DEFAULT_SKILL_NAME = 'E2E Skill';
const DEFAULT_SKILL_DESCRIPTION = 'E2E scripted workflow skill';
const DEFAULT_SKILL_CONTENT =
  '# Workflow\nFollow the scripted E2E skill instructions.';

export function splitFirstPipe(raw: string): readonly [string, string] {
  const idx = raw.indexOf('|');
  if (idx === -1) {
    return [raw.trim(), ''];
  }
  return [raw.slice(0, idx).trim(), raw.slice(idx + 1).trim()];
}

function parseMountTarget(raw: string | undefined): SkillMountTarget {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'self') {
    return { kind: 'self' };
  }
  if (trimmed.toLowerCase() === 'none') {
    return { kind: 'none' };
  }
  const botNames = trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (botNames.length === 0) {
    return { kind: 'self' };
  }
  return { kind: 'names', botNames };
}

export function parseSkillDirective(
  message: string,
): ParsedSkillDirective | null {
  const trimmed = message.trim();

  const createMatch = /^\[e2e:skill-create\]\s*(.*)$/is.exec(trimmed);
  if (createMatch) {
    const [rawName = '', rawDesc = '', rawContent = '', rawMountTarget] = (
      createMatch[1] ?? ''
    )
      .split('|')
      .map((part) => part.trim());
    return {
      kind: 'skill-create',
      name: rawName || DEFAULT_SKILL_NAME,
      description: rawDesc || DEFAULT_SKILL_DESCRIPTION,
      content: rawContent || DEFAULT_SKILL_CONTENT,
      mountTarget: parseMountTarget(rawMountTarget),
    };
  }

  const updateMatch = /^\[e2e:skill-update\]\s*(.*)$/is.exec(trimmed);
  if (updateMatch) {
    const [slug, newContent] = splitFirstPipe(updateMatch[1] ?? '');
    return {
      kind: 'skill-update',
      slug,
      newContent,
    };
  }

  const mountMatch = /^\[e2e:skill-mount\]\s*(.*)$/is.exec(trimmed);
  if (mountMatch) {
    const [rawBotTarget, rawSlugs] = splitFirstPipe(mountMatch[1] ?? '');
    const botTarget = rawBotTarget || 'self';
    const normalizedSlugs = rawSlugs.trim();
    const skillSlugs =
      !normalizedSlugs || normalizedSlugs.toLowerCase() === 'none'
        ? []
        : normalizedSlugs
            .split(',')
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0);
    return {
      kind: 'skill-mount',
      botTarget,
      skillSlugs,
    };
  }

  if (/^\[e2e:skill-probe\]\s*$/is.test(trimmed)) {
    return { kind: 'skill-probe' };
  }

  return null;
}

const YAML_FRONTMATTER_RE = /^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/;

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

function stripYamlFrontmatter(markdown: string): string {
  return markdown.replace(YAML_FRONTMATTER_RE, '').trim();
}

export async function probeMaterializedSkills(
  claudeConfigDir: string,
  mountedSkillSlugs?: readonly string[],
): Promise<string> {
  const cfg = basename(claudeConfigDir);
  const skillsDir = join(claudeConfigDir, 'skills');

  if (!mountedSkillSlugs || mountedSkillSlugs.length === 0) {
    let filesLabel = 'none';
    try {
      const entries = (await readdir(skillsDir)).sort();
      filesLabel = entries.length > 0 ? entries.join(',') : 'none';
    } catch (err) {
      if (!isEnoent(err)) {
        throw err;
      }
    }
    return `Mounted skills: none (cfg=${cfg}, files=${filesLabel})`;
  }

  const summaries: string[] = [];
  for (const slug of mountedSkillSlugs) {
    const skillFilePath = join(skillsDir, slug, 'SKILL.md');
    try {
      const raw = await readFile(skillFilePath, 'utf8');
      summaries.push(`${slug}=${stripYamlFrontmatter(raw)}`);
    } catch (err) {
      if (isEnoent(err)) {
        summaries.push(`${slug}:MISSING`);
      } else {
        throw err;
      }
    }
  }

  return `Mounted skills (cfg=${cfg}): ${summaries.join(' | ')}`;
}

interface SelfConfigToolResultLike {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly data?: unknown;
}

export type PreparedSkillAction =
  | { readonly kind: 'reply'; readonly replyText: string }
  | {
      readonly kind: 'tool';
      readonly name: 'create_skill' | 'update_skill' | 'set_bot_skills';
      readonly summary: string;
      readonly input: Record<string, unknown>;
      readonly formatReply: (result: SelfConfigToolResultLike) => string;
    };

interface ListedBotSummary {
  readonly id: string;
  readonly name: string;
}

interface ListedSkillSummary {
  readonly id: string;
  readonly slug: string;
}

function extractListedBots(data: unknown): readonly ListedBotSummary[] {
  if (!data || typeof data !== 'object') {
    return [];
  }
  const bots = (data as { bots?: unknown }).bots;
  if (!Array.isArray(bots)) {
    return [];
  }
  return bots.filter(
    (entry): entry is ListedBotSummary =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as { id?: unknown }).id === 'string' &&
      typeof (entry as { name?: unknown }).name === 'string',
  );
}

function extractListedSkills(data: unknown): readonly ListedSkillSummary[] {
  if (!data || typeof data !== 'object') {
    return [];
  }
  const record = data as { skill?: unknown; skills?: unknown };
  const rawList = Array.isArray(record.skills)
    ? record.skills
    : record.skill
      ? [record.skill]
      : [];
  return rawList.filter(
    (entry): entry is ListedSkillSummary =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as { id?: unknown }).id === 'string' &&
      typeof (entry as { slug?: unknown }).slug === 'string',
  );
}

function extractSkillSlug(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') {
    return undefined;
  }
  const skill = (data as { skill?: unknown }).skill;
  if (
    skill &&
    typeof skill === 'object' &&
    typeof (skill as { slug?: unknown }).slug === 'string'
  ) {
    return (skill as { slug: string }).slug;
  }
  return undefined;
}

async function resolveBotIdsByName(
  request: InferenceRunRequest,
  names: readonly string[],
): Promise<
  | { readonly ok: true; readonly botIds: readonly string[] }
  | { readonly ok: false; readonly code: string; readonly message: string }
> {
  const needsLookup = names.some((name) => name.toLowerCase() !== 'self');
  let listedBots: readonly ListedBotSummary[] = [];
  if (needsLookup) {
    const listed = await request.selfConfigTools.invoke('list_bots', {});
    if (!listed.ok) {
      return { ok: false, code: listed.code, message: listed.message };
    }
    listedBots = extractListedBots(listed.data);
  }

  const botIds: string[] = [];
  for (const name of names) {
    if (name.toLowerCase() === 'self') {
      botIds.push(request.bot.id);
      continue;
    }
    const matched = listedBots.find(
      (bot) => bot.name.trim().toLowerCase() === name.toLowerCase(),
    );
    if (!matched) {
      return {
        ok: false,
        code: 'BOT_NOT_FOUND',
        message: `Bot not found: ${name}`,
      };
    }
    botIds.push(matched.id);
  }
  return { ok: true, botIds };
}

export async function prepareSkillDirective(
  directive: ParsedSkillDirective,
  request: InferenceRunRequest,
): Promise<PreparedSkillAction> {
  if (directive.kind === 'skill-probe') {
    const replyText = await probeMaterializedSkills(
      request.claudeConfigDir,
      request.mountedSkillSlugs,
    );
    return { kind: 'reply', replyText };
  }

  if (directive.kind === 'skill-create') {
    let mountBotIds: readonly string[] | undefined;
    if (directive.mountTarget.kind === 'none') {
      mountBotIds = [];
    } else if (directive.mountTarget.kind === 'names') {
      const resolved = await resolveBotIdsByName(
        request,
        directive.mountTarget.botNames,
      );
      if (!resolved.ok) {
        return {
          kind: 'reply',
          replyText: `Skill creation failed (${resolved.code}): ${resolved.message}`,
        };
      }
      mountBotIds = resolved.botIds;
    }

    const input: Record<string, unknown> = {
      name: directive.name,
      description: directive.description,
      content: directive.content,
      ...(mountBotIds !== undefined ? { mountBotIds } : {}),
    };
    return {
      kind: 'tool',
      name: 'create_skill',
      summary: `create_skill: ${directive.name}`,
      input,
      formatReply: (result) => {
        if (!result.ok) {
          return `Skill creation failed (${result.code}): ${result.message}`;
        }
        const slug = extractSkillSlug(result.data);
        return `Created Skill "${directive.name}"${slug ? ` (${slug})` : ''}.`;
      },
    };
  }

  if (directive.kind === 'skill-update') {
    if (!directive.slug || !directive.newContent) {
      return {
        kind: 'reply',
        replyText:
          'Skill update failed (VALIDATION_ERROR): slug and newContent are required.',
      };
    }
    const listed = await request.selfConfigTools.invoke('list_skills', {
      slug: directive.slug,
    });
    const skillId = extractListedSkills(listed.data)[0]?.id;
    if (!listed.ok || !skillId) {
      return {
        kind: 'reply',
        replyText: `Skill update failed (${listed.ok ? 'SKILL_NOT_FOUND' : listed.code}): ${listed.message}`,
      };
    }
    return {
      kind: 'tool',
      name: 'update_skill',
      summary: `update_skill: ${directive.slug}`,
      input: { skillId, content: directive.newContent },
      formatReply: (result) =>
        result.ok
          ? `Updated Skill "${directive.slug}".`
          : `Skill update failed (${result.code}): ${result.message}`,
    };
  }

  // directive.kind === 'skill-mount'
  const resolvedBot = await resolveBotIdsByName(request, [directive.botTarget]);
  if (!resolvedBot.ok) {
    return {
      kind: 'reply',
      replyText: `Skill mount failed (${resolvedBot.code}): ${resolvedBot.message}`,
    };
  }
  const targetBotId = resolvedBot.botIds[0]!;

  let skillIds: string[] = [];
  if (directive.skillSlugs.length > 0) {
    const listed = await request.selfConfigTools.invoke('list_skills', {});
    if (!listed.ok) {
      return {
        kind: 'reply',
        replyText: `Skill mount failed (${listed.code}): ${listed.message}`,
      };
    }
    const skillsBySlug = new Map(
      extractListedSkills(listed.data).map((skill) => [skill.slug, skill.id]),
    );
    const missing: string[] = [];
    for (const slug of directive.skillSlugs) {
      const id = skillsBySlug.get(slug);
      if (!id) {
        missing.push(slug);
      } else {
        skillIds.push(id);
      }
    }
    if (missing.length > 0) {
      return {
        kind: 'reply',
        replyText: `Skill mount failed (SKILL_NOT_FOUND): Skill not found: ${missing.join(', ')}`,
      };
    }
  }

  const summarySlugs =
    directive.skillSlugs.length > 0 ? directive.skillSlugs.join(', ') : 'none';
  return {
    kind: 'tool',
    name: 'set_bot_skills',
    summary: `set_bot_skills: ${directive.botTarget}`,
    input: { botId: targetBotId, skillIds },
    formatReply: (result) =>
      result.ok
        ? `Updated mounted Skills for "${directive.botTarget}": ${summarySlugs}.`
        : `Skill mount failed (${result.code}): ${result.message}`,
  };
}

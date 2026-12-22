import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { SKILL_SLUG_PATTERN, type SkillDto } from '@bots/protocol';
import { stringify as stringifyYaml } from 'yaml';

export function renderSkillMarkdown(
  skill: Pick<SkillDto, 'slug' | 'description' | 'content'>,
): string {
  if (!SKILL_SLUG_PATTERN.test(skill.slug)) {
    throw new Error(`Unsafe skill slug for materialization: "${skill.slug}"`);
  }
  const frontmatter = stringifyYaml(
    {
      name: skill.slug,
      description: skill.description,
    },
    {
      defaultStringType: 'QUOTE_DOUBLE',
      lineWidth: 0,
    },
  ).trimEnd();
  return `---\n${frontmatter}\n---\n\n${skill.content}`;
}

export async function materializeSkillsToConfigDir(
  claudeConfigDir: string,
  skills: readonly SkillDto[],
): Promise<string[]> {
  if (skills.length === 0) {
    return [];
  }
  const skillsRoot = resolve(claudeConfigDir, 'skills');
  const slugs: string[] = [];
  const seen = new Set<string>();

  for (const skill of skills) {
    if (!SKILL_SLUG_PATTERN.test(skill.slug)) {
      throw new Error(`Unsafe skill slug for materialization: "${skill.slug}"`);
    }
    if (seen.has(skill.slug)) {
      continue;
    }
    seen.add(skill.slug);

    const skillDir = resolve(skillsRoot, skill.slug);
    if (!skillDir.startsWith(`${skillsRoot}${sep}`)) {
      throw new Error(`Skill path escapes config directory: "${skill.slug}"`);
    }
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      renderSkillMarkdown(skill),
      'utf8',
    );
    slugs.push(skill.slug);
  }

  return slugs;
}

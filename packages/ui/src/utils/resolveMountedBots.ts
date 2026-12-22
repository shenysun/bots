import type { BotDto, SkillDto } from '@bots/protocol';

/**
 * Resolves the Bots mounted on a Skill in the deterministic order of `bots`,
 * ignoring stale or unowned Bot IDs.
 */
export function resolveMountedBots(
  skill: Pick<SkillDto, 'mountedBotIds'>,
  bots: readonly BotDto[],
): BotDto[] {
  if (skill.mountedBotIds.length === 0 || bots.length === 0) {
    return [];
  }
  const mountedIds = new Set(skill.mountedBotIds);
  return bots.filter((bot) => mountedIds.has(bot.id));
}

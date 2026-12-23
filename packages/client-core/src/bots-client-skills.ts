import type { SkillDto } from '@bots/protocol';
import type { ClientState } from './bots-client-state.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientSkillContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

function cloneSkill(skill: SkillDto): SkillDto {
  return {
    ...skill,
    mountedBotIds: [...skill.mountedBotIds],
  };
}

export function reduceSkillsUpdated(
  skills: readonly SkillDto[],
): Partial<ClientState> {
  return {
    skills: skills.map(cloneSkill),
  };
}

export function reduceSkillDeleted(
  state: ClientState,
  skillId: string,
): Partial<ClientState> {
  return {
    skills: state.skills.filter((s) => s.id !== skillId),
    bots: state.bots.map((bot) =>
      bot.skillIds?.includes(skillId)
        ? { ...bot, skillIds: bot.skillIds.filter((id) => id !== skillId) }
        : bot,
    ),
  };
}

export async function refreshSkillsInClient(
  ctx: BotsClientSkillContext,
): Promise<SkillDto[]> {
  const { skills } = await ctx.ws.call('skills.list', {});
  const next = skills.map(cloneSkill);
  ctx.updateState({ skills: next });
  return next.map(cloneSkill);
}

export async function deleteSkillInClient(
  ctx: BotsClientSkillContext,
  skillId: string,
): Promise<void> {
  await ctx.ws.call('skills.delete', { skillId });
  ctx.updateState(reduceSkillDeleted(ctx.getState(), skillId));
}

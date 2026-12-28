import type {
  SkillsCreateParams,
  SkillDto,
  SkillsDraftFromSessionParams,
  SkillsDraftFromSessionResult,
} from '@bots/protocol';
import type { ClientState } from './bots-client-state.js';
import { messagesOf } from './run-events.js';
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

/** The LLM drafting call outlasts the default 15 s RPC deadline. */
export const SKILL_DRAFT_TIMEOUT_MS = 45_000;

export function draftSkillFromSessionInClient(
  ctx: BotsClientSkillContext,
  params: SkillsDraftFromSessionParams,
): Promise<SkillsDraftFromSessionResult> {
  return ctx.ws.call('skills.draftFromSession', params, undefined, {
    timeoutMs: SKILL_DRAFT_TIMEOUT_MS,
  });
}

/** State follows from the `skills.updated` / `bots.updated` broadcasts. */
export async function createSkillInClient(
  ctx: BotsClientSkillContext,
  params: SkillsCreateParams,
): Promise<SkillDto> {
  const { skill } = await ctx.ws.call('skills.create', params);
  return skill;
}

/** Whether the Session holds messages from before the active run's prompt. */
export function hasSettledMessages(
  state: ClientState,
  sessionId: string | null,
): boolean {
  if (sessionId === null) return false;
  const messages = messagesOf(state, sessionId);
  const run = state.activeRunBySessionId[sessionId];
  if (run === undefined) return messages.length > 0;
  const promptIndex = messages.findIndex((m) => m.id === run.prompt.id);
  return (promptIndex === -1 ? messages.length : promptIndex) > 0;
}

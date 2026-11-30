import type { BotDto, GroupDto } from '@bots/protocol';
import type { BotRecord, BotsRepository } from '../repositories/types.js';

export type SessionScope =
  | { readonly kind: 'dm'; readonly botRecord: BotRecord; readonly bot: BotDto }
  | {
      readonly kind: 'group';
      readonly group: GroupDto;
      readonly members: readonly BotDto[];
    };

/** Resolves a sessionId to either a DM Bot or a Group with ordered members. */
export async function resolveSessionScope(
  repository: BotsRepository,
  sessionId: string,
  userId: string,
): Promise<SessionScope | null> {
  const botRecord = await repository.findBotRecordByIdForUser(
    sessionId,
    userId,
  );
  if (botRecord) {
    const { sdkSessionId: _sdk, ...bot } = botRecord;
    return { kind: 'dm', botRecord, bot };
  }
  const group = await repository.findGroupByIdForUser(sessionId, userId);
  if (!group) {
    return null;
  }
  const userBots = await repository.listBotsByUserId(userId);
  const botById = new Map(userBots.map((bot) => [bot.id, bot]));
  const members: BotDto[] = [];
  for (const memberId of group.memberBotIds) {
    const bot = botById.get(memberId);
    if (bot) {
      members.push(bot);
    }
  }
  return { kind: 'group', group, members };
}

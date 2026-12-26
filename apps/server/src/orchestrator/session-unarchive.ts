import type { BotDto, GroupDto } from '@bots/protocol';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import type { SessionScope } from './session-scope.js';

/**
 * Persists a Bot's archived state before broadcasting the refreshed Bot list.
 */
export async function setBotArchivedAndBroadcast(
  repository: BotsRepository,
  registry: WsConnectionRegistry,
  botId: string,
  userId: string,
  archived: boolean,
): Promise<BotDto | null> {
  const updated = await repository.setBotArchived(botId, userId, archived);
  if (!updated) {
    return null;
  }
  const bots = await repository.listBotsByUserId(userId);
  registry.broadcastToUser(userId, 'bots.updated', { bots });
  return updated;
}

/**
 * Persists a Group's archived state before broadcasting the updated Group.
 */
export async function setGroupArchivedAndBroadcast(
  repository: BotsRepository,
  registry: WsConnectionRegistry,
  groupId: string,
  userId: string,
  archived: boolean,
): Promise<GroupDto | null> {
  const updated = await repository.setGroupArchived(groupId, userId, archived);
  if (!updated) {
    return null;
  }
  registry.broadcastToUser(userId, 'groups.updated', { group: updated });
  return updated;
}

/**
 * Unarchives an archived Bot or Group before dispatching an interactive turn,
 * persisting `archivedAt = null` prior to broadcasting the updated state.
 */
export async function unarchiveSessionIfArchived(
  repository: BotsRepository,
  registry: WsConnectionRegistry,
  userId: string,
  scope: SessionScope,
): Promise<void> {
  if (scope.kind === 'dm') {
    if (!scope.bot.archivedAt) {
      return;
    }
    await setBotArchivedAndBroadcast(
      repository,
      registry,
      scope.bot.id,
      userId,
      false,
    );
    return;
  }

  if (!scope.group.archivedAt) {
    return;
  }
  await setGroupArchivedAndBroadcast(
    repository,
    registry,
    scope.group.id,
    userId,
    false,
  );
}

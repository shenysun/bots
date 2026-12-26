import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import type { SessionScope } from './session-scope.js';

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
    const updated = await repository.setBotArchived(scope.bot.id, userId, false);
    if (!updated) {
      return;
    }
    const bots = await repository.listBotsByUserId(userId);
    registry.broadcastToUser(userId, 'bots.updated', { bots });
    return;
  }

  if (!scope.group.archivedAt) {
    return;
  }
  const updated = await repository.setGroupArchived(
    scope.group.id,
    userId,
    false,
  );
  if (!updated) {
    return;
  }
  registry.broadcastToUser(userId, 'groups.updated', { group: updated });
}

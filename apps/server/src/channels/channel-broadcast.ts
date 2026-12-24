import type { ExternalChannelDto } from '@bots/protocol';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';

/**
 * Reads the user's current non-deleted External Channels and broadcasts
 * `channels.updated` strictly after DB state has settled.
 */
export async function broadcastUserChannels(
  repository: BotsRepository,
  registry: WsConnectionRegistry,
  userId: string,
): Promise<ExternalChannelDto[]> {
  const channels = await repository.channels.listChannelsByUserId(userId);
  registry.broadcastToUser(userId, 'channels.updated', { channels });
  return channels;
}

/**
 * Captures the user's current binding count before a Bot or Group deletion
 * cascade and returns a post-commit hook that broadcasts `channels.updated`
 * only if at least one binding was removed.
 */
export async function captureChannelBroadcastOnChange(
  repository: BotsRepository,
  registry: WsConnectionRegistry,
  userId: string,
): Promise<() => Promise<void>> {
  const previousCount = (
    await repository.channels.listBindingsByUserId(userId)
  ).length;
  return async () => {
    if (previousCount === 0) {
      return;
    }
    const nextCount = (
      await repository.channels.listBindingsByUserId(userId)
    ).length;
    if (nextCount !== previousCount) {
      await broadcastUserChannels(repository, registry, userId);
    }
  };
}

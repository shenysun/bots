import type { RoutineDto } from '@bots/protocol';
import { toRoutineDto } from '../repositories/routine-types.js';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';

export type WebhookUrlBuilder = (routineId: string) => string;

export interface RoutineRuntimeConfig {
  readonly buildWebhookUrlForId?: WebhookUrlBuilder;
  readonly nowMs?: () => number;
  readonly digestSchedulerEnabled?: boolean;
}

/**
 * Reads the user's current non-deleted routines from the repository and
 * broadcasts `routines.updated` strictly after DB state has settled.
 */
export async function broadcastUserRoutines(
  repository: BotsRepository,
  registry: WsConnectionRegistry,
  userId: string,
  buildWebhookUrlForId?: WebhookUrlBuilder,
): Promise<RoutineDto[]> {
  const records = await repository.listRoutinesByUserId(userId);
  const routines = records.map((record) =>
    toRoutineDto(record, buildWebhookUrlForId),
  );
  registry.broadcastToUser(userId, 'routines.updated', { routines });
  return routines;
}

export async function broadcastUserRoutinesIfChanged(
  repository: BotsRepository,
  registry: WsConnectionRegistry,
  userId: string,
  previousCount: number,
  buildWebhookUrlForId?: WebhookUrlBuilder,
): Promise<void> {
  if (previousCount === 0) {
    return;
  }
  const records = await repository.listRoutinesByUserId(userId);
  if (records.length !== previousCount) {
    registry.broadcastToUser(userId, 'routines.updated', {
      routines: records.map((record) =>
        toRoutineDto(record, buildWebhookUrlForId),
      ),
    });
  }
}

export async function captureRoutineBroadcastOnChange(
  repository: BotsRepository,
  registry: WsConnectionRegistry,
  userId: string,
  buildWebhookUrlForId?: WebhookUrlBuilder,
): Promise<() => Promise<void>> {
  const previousCount = (await repository.listRoutinesByUserId(userId)).length;
  return () =>
    broadcastUserRoutinesIfChanged(
      repository,
      registry,
      userId,
      previousCount,
      buildWebhookUrlForId,
    );
}

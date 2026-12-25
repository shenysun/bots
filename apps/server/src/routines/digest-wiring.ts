import type { FastifyBaseLogger } from 'fastify';
import type { ChannelBridge } from '../channels/channel-bridge.js';
import type { ServerEnv } from '../config/env.js';
import type { ApprovalCoordinator } from '../execution/approval-coordinator.js';
import {
  toDigestSettingsDto,
  type DigestSettingsRecord,
} from '../repositories/digest-types.js';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import { DigestScheduler } from './digest-scheduler.js';

export interface DigestRuntimeConfig {
  readonly schedulerEnabled: boolean;
  readonly nowMs?: () => number;
  readonly publicBaseUrl?: string;
  readonly sendNowCooldownByUser: Map<string, number>;
}

export interface DigestBroadcastDeps {
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly schedulerEnabled?: boolean;
}

export interface CreateDigestWiringInput {
  readonly env: Pick<ServerEnv, 'CHANNELS_ENABLED' | 'PUBLIC_BASE_URL'>;
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly approvalCoordinator: ApprovalCoordinator;
  readonly channelBridge: ChannelBridge;
  readonly nowMs?: () => number;
  readonly pollIntervalMs?: number;
  readonly logger?: FastifyBaseLogger;
}

export interface DigestWiring {
  readonly digestScheduler: DigestScheduler;
  readonly digestRuntime: DigestRuntimeConfig;
}

export function createDigestWiring(
  input: CreateDigestWiringInput,
): DigestWiring {
  const schedulerEnabled = input.env.CHANNELS_ENABLED;
  const digestRuntime: DigestRuntimeConfig = {
    schedulerEnabled,
    nowMs: input.nowMs,
    publicBaseUrl: input.env.PUBLIC_BASE_URL,
    sendNowCooldownByUser: new Map<string, number>(),
  };
  const digestScheduler = new DigestScheduler({
    repository: input.repository,
    registry: input.registry,
    approvalCoordinator: input.approvalCoordinator,
    channelBridge: input.channelBridge,
    publicBaseUrl: input.env.PUBLIC_BASE_URL,
    pollIntervalMs: input.pollIntervalMs,
    nowMs: input.nowMs,
    schedulerEnabled,
    logger: input.logger,
  });
  return { digestScheduler, digestRuntime };
}

function digestSettingsChanged(
  before: DigestSettingsRecord,
  after: DigestSettingsRecord | null,
): boolean {
  if (!after) {
    return true;
  }
  return (
    before.channelBindingId !== after.channelBindingId ||
    before.enabled !== after.enabled ||
    before.nextDeliveryAt !== after.nextDeliveryAt
  );
}

/**
 * Compares a user's persisted Routine Digest settings against a pre-mutation
 * snapshot and broadcasts `digest.settings.updated` strictly after DB state
 * has settled when a delete cascade cleared the configured binding.
 */
export async function broadcastDigestSettingsIfChanged(
  deps: DigestBroadcastDeps,
  userId: string,
  beforeSnapshot: DigestSettingsRecord | null,
): Promise<boolean> {
  if (!beforeSnapshot || beforeSnapshot.channelBindingId === null) {
    return false;
  }
  const after = await deps.repository.digest.getByUserId(userId);
  if (!digestSettingsChanged(beforeSnapshot, after)) {
    return false;
  }
  const settings = toDigestSettingsDto(after, deps.schedulerEnabled ?? true);
  deps.registry.broadcastToUser(userId, 'digest.settings.updated', {
    settings,
  });
  return true;
}

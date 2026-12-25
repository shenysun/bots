import {
  ActivityDigestParamsSchema,
  DIGEST_SETTINGS_DEFAULTS,
  DigestSendNowParamsSchema,
  DigestSettingsGetParamsSchema,
  DigestSettingsUpdateParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { ChannelBridge } from '../../channels/channel-bridge.js';
import type { ApprovalCoordinator } from '../../execution/approval-coordinator.js';
import type { ExternalChannelRecord } from '../../repositories/channel-types.js';
import {
  toDigestSettingsDto,
  truncateDigestError,
} from '../../repositories/digest-types.js';
import type { BotsRepository } from '../../repositories/types.js';
import { validateDigestSchedule } from '../../routines/digest-schedule.js';
import type { DigestRuntimeConfig } from '../../routines/digest-wiring.js';
import {
  buildRoutineDigest,
  formatRoutineDigestText,
} from '../../routines/routine-digest.js';
import type { WsConnectionRegistry } from '../connection.js';

const HOUR_MS = 60 * 60 * 1000;
export const DIGEST_SEND_NOW_COOLDOWN_MS = 10_000;
const fallbackCooldownByRepo = new WeakMap<BotsRepository, Map<string, number>>();

function getCooldownMap(ctx: DigestHandlerContext): Map<string, number> {
  if (ctx.digestRuntime) {
    return ctx.digestRuntime.sendNowCooldownByUser;
  }
  let map = fallbackCooldownByRepo.get(ctx.repository);
  if (!map) {
    map = new Map<string, number>();
    fallbackCooldownByRepo.set(ctx.repository, map);
  }
  return map;
}

export interface DigestHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly approvalCoordinator?: ApprovalCoordinator;
  readonly channelBridge?: ChannelBridge;
  readonly digestRuntime?: DigestRuntimeConfig;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(
      schema: S,
      message: string,
    ): S['_output'] | null;
  };
}

export async function handleActivityDigest(
  ctx: DigestHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ActivityDigestParamsSchema,
    'Invalid activity.digest params',
  );
  if (params === null) {
    return;
  }
  const windowHours =
    params?.windowHours ??
    (await ctx.repository.digest.getByUserId(ctx.conn.userId))?.lookbackHours ??
    DIGEST_SETTINGS_DEFAULTS.lookbackHours;
  const nowMs = ctx.digestRuntime?.nowMs ?? Date.now;
  const windowEnd = new Date(nowMs());
  const windowStart = new Date(windowEnd.getTime() - windowHours * HOUR_MS);
  const runs = await ctx.repository.listRoutineRunsByUserInWindow(
    ctx.conn.userId,
    windowStart,
    windowEnd,
  );
  const attentionItems = ctx.approvalCoordinator
    ? ctx.approvalCoordinator.listPendingByUser(ctx.conn.userId)
    : [];
  const digest = buildRoutineDigest(runs, attentionItems.length, {
    windowStart,
    windowEnd,
    windowHours,
    generatedAt: windowEnd,
  });
  ctx.reply.ok(digest);
}

export async function handleDigestSettingsGet(
  ctx: DigestHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    DigestSettingsGetParamsSchema,
    'Invalid digest.settings.get params',
  );
  if (params === null) {
    return;
  }
  const record = await ctx.repository.digest.getByUserId(ctx.conn.userId);
  const schedulerEnabled = ctx.digestRuntime?.schedulerEnabled ?? true;
  ctx.reply.ok(toDigestSettingsDto(record, schedulerEnabled));
}

type BindingValidationFailure = {
  readonly ok: false;
  readonly code: ErrorCode;
  readonly message: string;
};

type BindingValidationSuccess = {
  readonly ok: true;
  readonly channel: ExternalChannelRecord;
  readonly externalChatId: string;
};

async function validateDigestDmBinding(
  repository: BotsRepository,
  userId: string,
  channelBindingId: string,
  conflictOnAllErrors: boolean,
): Promise<BindingValidationSuccess | BindingValidationFailure> {
  const binding = await repository.channels.findBindingByIdForUser(
    channelBindingId,
    userId,
  );
  if (!binding) {
    return {
      ok: false,
      code: conflictOnAllErrors ? 'CONFLICT' : 'NOT_FOUND',
      message: 'Configured digest delivery channel binding was not found',
    };
  }
  if (binding.externalChatType !== 'dm') {
    return {
      ok: false,
      code: conflictOnAllErrors ? 'CONFLICT' : 'VALIDATION_ERROR',
      message:
        'Routine Digest can only be delivered to a private DM channel binding',
    };
  }
  const channel = await repository.channels.findChannelByIdForUser(
    binding.channelId,
    userId,
  );
  if (!channel || channel.deletedAt !== null) {
    return {
      ok: false,
      code: conflictOnAllErrors ? 'CONFLICT' : 'NOT_FOUND',
      message: 'Configured digest delivery channel was not found',
    };
  }
  if (!channel.enabled) {
    return {
      ok: false,
      code: 'CONFLICT',
      message: 'Configured digest delivery channel is disabled',
    };
  }
  return {
    ok: true,
    channel,
    externalChatId: binding.externalChatId,
  };
}

export async function handleDigestSettingsUpdate(
  ctx: DigestHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    DigestSettingsUpdateParamsSchema,
    'Invalid digest.settings.update params',
  );
  if (!params) {
    return;
  }

  const existing = await ctx.repository.digest.getByUserId(ctx.conn.userId);
  const enabled =
    params.enabled ?? existing?.enabled ?? DIGEST_SETTINGS_DEFAULTS.enabled;
  const deliveryTimeLocal =
    params.deliveryTimeLocal ??
    existing?.deliveryTimeLocal ??
    DIGEST_SETTINGS_DEFAULTS.deliveryTimeLocal;
  const timezone = (
    params.timezone ??
    existing?.timezone ??
    DIGEST_SETTINGS_DEFAULTS.timezone
  ).trim();
  const lookbackHours =
    params.lookbackHours ??
    existing?.lookbackHours ??
    DIGEST_SETTINGS_DEFAULTS.lookbackHours;
  const skipIfEmpty =
    params.skipIfEmpty ??
    existing?.skipIfEmpty ??
    DIGEST_SETTINGS_DEFAULTS.skipIfEmpty;
  const channelBindingId =
    params.channelBindingId !== undefined
      ? params.channelBindingId
      : (existing?.channelBindingId ?? null);

  const now = new Date((ctx.digestRuntime?.nowMs ?? Date.now)());
  const scheduleCheck = validateDigestSchedule(
    deliveryTimeLocal,
    timezone,
    now,
  );
  if (!scheduleCheck.ok) {
    ctx.reply.error('VALIDATION_ERROR', scheduleCheck.reason);
    return;
  }

  const schedulerEnabled = ctx.digestRuntime?.schedulerEnabled ?? true;
  if (enabled && !schedulerEnabled) {
    ctx.reply.error(
      'CONFLICT',
      'Scheduled digest delivery is disabled on this server',
    );
    return;
  }

  if (enabled && channelBindingId === null) {
    ctx.reply.error(
      'VALIDATION_ERROR',
      'A private DM channel binding is required to enable scheduled digest delivery',
    );
    return;
  }

  const shouldValidateBinding =
    channelBindingId !== null &&
    (enabled || params.channelBindingId !== undefined);
  if (shouldValidateBinding) {
    const bindingCheck = await validateDigestDmBinding(
      ctx.repository,
      ctx.conn.userId,
      channelBindingId,
      false,
    );
    if (!bindingCheck.ok) {
      ctx.reply.error(bindingCheck.code, bindingCheck.message);
      return;
    }
  }

  const nextDeliveryAt = enabled ? scheduleCheck.nextDeliveryAt : null;
  const saved = await ctx.repository.digest.upsertByUserId(ctx.conn.userId, {
    enabled,
    deliveryTimeLocal,
    timezone,
    lookbackHours,
    skipIfEmpty,
    channelBindingId,
    nextDeliveryAt,
    now,
  });
  const dto = toDigestSettingsDto(saved, schedulerEnabled);
  ctx.registry.broadcastToUser(ctx.conn.userId, 'digest.settings.updated', {
    settings: dto,
  });
  ctx.reply.ok(dto);
}

export async function handleDigestSendNow(
  ctx: DigestHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    DigestSendNowParamsSchema,
    'Invalid digest.sendNow params',
  );
  if (params === null) {
    return;
  }
  if (!ctx.channelBridge) {
    ctx.reply.error('INTERNAL_ERROR', 'Channel bridge is not available');
    return;
  }

  const nowMsFn = ctx.digestRuntime?.nowMs ?? Date.now;
  const cooldownMap = getCooldownMap(ctx);
  const initialNowMs = nowMsFn();
  const prevSentAt = cooldownMap.get(ctx.conn.userId);
  if (
    prevSentAt !== undefined &&
    initialNowMs - prevSentAt < DIGEST_SEND_NOW_COOLDOWN_MS
  ) {
    ctx.reply.error(
      'RATE_LIMITED',
      'Please wait 10 seconds before sending another Routine Digest',
    );
    return;
  }

  const existing = await ctx.repository.digest.getByUserId(ctx.conn.userId);
  if (!existing || !existing.channelBindingId) {
    ctx.reply.error(
      'CONFLICT',
      'No digest delivery channel binding is configured',
    );
    return;
  }

  const bindingCheck = await validateDigestDmBinding(
    ctx.repository,
    ctx.conn.userId,
    existing.channelBindingId,
    true,
  );
  if (!bindingCheck.ok) {
    ctx.reply.error(bindingCheck.code, bindingCheck.message);
    return;
  }

  const sendStartMs = nowMsFn();
  const latestSentAt = cooldownMap.get(ctx.conn.userId);
  if (
    latestSentAt !== undefined &&
    sendStartMs - latestSentAt < DIGEST_SEND_NOW_COOLDOWN_MS
  ) {
    ctx.reply.error(
      'RATE_LIMITED',
      'Please wait 10 seconds before sending another Routine Digest',
    );
    return;
  }
  cooldownMap.set(ctx.conn.userId, sendStartMs);

  const windowHours = params?.windowHours ?? existing.lookbackHours;
  const windowEnd = new Date(sendStartMs);
  const windowStart = new Date(windowEnd.getTime() - windowHours * HOUR_MS);
  const runs = await ctx.repository.listRoutineRunsByUserInWindow(
    ctx.conn.userId,
    windowStart,
    windowEnd,
  );
  const attentionItems = ctx.approvalCoordinator
    ? ctx.approvalCoordinator.listPendingByUser(ctx.conn.userId)
    : [];
  const digest = buildRoutineDigest(runs, attentionItems.length, {
    windowStart,
    windowEnd,
    windowHours,
    generatedAt: windowEnd,
  });
  const text = formatRoutineDigestText(digest, attentionItems, {
    timezone: existing.timezone,
    publicBaseUrl: ctx.digestRuntime?.publicBaseUrl,
  });

  const schedulerEnabled = ctx.digestRuntime?.schedulerEnabled ?? true;
  try {
    await ctx.channelBridge.sendTextOrThrow(
      bindingCheck.channel.id,
      bindingCheck.externalChatId,
      text,
    );
  } catch (err) {
    const rawError =
      err instanceof Error && err.message.trim().length > 0
        ? err.message
        : 'Failed to deliver Routine Digest';
    const error =
      truncateDigestError(rawError) ?? 'Failed to deliver Routine Digest';
    const failedAt = new Date(nowMsFn());
    const updated = await ctx.repository.digest.recordDeliveryOutcome(
      ctx.conn.userId,
      { lastError: error, now: failedAt },
    );
    const settings = toDigestSettingsDto(
      updated ?? existing,
      schedulerEnabled,
    );
    ctx.registry.broadcastToUser(ctx.conn.userId, 'digest.settings.updated', {
      settings,
    });
    ctx.reply.ok({
      delivered: false as const,
      error,
      digest,
      settings,
    });
    return;
  }

  const deliveredAt = new Date(nowMsFn());
  const updated = await ctx.repository.digest.recordDeliveryOutcome(
    ctx.conn.userId,
    {
      lastDeliveredAt: deliveredAt,
      lastError: null,
      now: deliveredAt,
    },
  );
  const settings = toDigestSettingsDto(updated ?? existing, schedulerEnabled);
  ctx.registry.broadcastToUser(ctx.conn.userId, 'digest.settings.updated', {
    settings,
  });
  ctx.reply.ok({
    delivered: true as const,
    deliveredAt: deliveredAt.toISOString(),
    digest,
    settings,
  });
}

export const digestRequestHandlers = {
  'activity.digest': (_req: unknown, ctx: DigestHandlerContext) =>
    handleActivityDigest(ctx),
  'digest.settings.get': (_req: unknown, ctx: DigestHandlerContext) =>
    handleDigestSettingsGet(ctx),
  'digest.settings.update': (_req: unknown, ctx: DigestHandlerContext) =>
    handleDigestSettingsUpdate(ctx),
  'digest.sendNow': (_req: unknown, ctx: DigestHandlerContext) =>
    handleDigestSendNow(ctx),
};

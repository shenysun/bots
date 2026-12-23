import {
  PushStatusParamsSchema,
  PushSubscribeParamsSchema,
  PushUnsubscribeParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import {
  PushEndpointValidationError,
  PushNotConfiguredError,
  type PushService,
} from '../../push/index.js';
import {
  PushSubscriptionLimitExceededError,
  PushSubscriptionOwnershipError,
} from '../../repositories/push-types.js';

export interface PushHandlerContext {
  readonly conn: { readonly userId: string };
  readonly pushService?: PushService;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

export async function handlePushStatus(ctx: PushHandlerContext): Promise<void> {
  const params = ctx.reply.params(
    PushStatusParamsSchema,
    'Invalid push.status params',
  );
  if (params === null) {
    return;
  }
  if (!ctx.pushService) {
    ctx.reply.ok({
      configured: false,
      vapidPublicKey: null,
      subscribed: false,
      subscriptionCount: 0,
    });
    return;
  }
  const capability = await ctx.pushService.getCapability(ctx.conn.userId);
  ctx.reply.ok(capability);
}

export async function handlePushSubscribe(
  ctx: PushHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    PushSubscribeParamsSchema,
    'Invalid push.subscribe params',
  );
  if (!params) {
    return;
  }
  if (!ctx.pushService) {
    ctx.reply.error('CONFLICT', 'Web Push is not configured on this server');
    return;
  }
  try {
    const result = await ctx.pushService.subscribe(ctx.conn.userId, params);
    ctx.reply.ok({
      subscribed: true as const,
      subscriptionId: result.subscription.id,
      capability: result.capability,
    });
  } catch (error) {
    if (error instanceof PushNotConfiguredError) {
      ctx.reply.error('CONFLICT', error.message);
    } else if (error instanceof PushEndpointValidationError) {
      ctx.reply.error('VALIDATION_ERROR', error.message);
    } else if (error instanceof PushSubscriptionLimitExceededError) {
      ctx.reply.error('CONFLICT', error.message);
    } else if (error instanceof PushSubscriptionOwnershipError) {
      ctx.reply.error('FORBIDDEN', error.message);
    } else {
      throw error;
    }
  }
}

export async function handlePushUnsubscribe(
  ctx: PushHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    PushUnsubscribeParamsSchema,
    'Invalid push.unsubscribe params',
  );
  if (!params) {
    return;
  }
  if (!ctx.pushService) {
    ctx.reply.ok({
      removed: false,
      capability: {
        configured: false,
        vapidPublicKey: null,
        subscribed: false,
        subscriptionCount: 0,
      },
    });
    return;
  }
  try {
    const result = await ctx.pushService.unsubscribe(
      ctx.conn.userId,
      params.endpoint,
    );
    ctx.reply.ok(result);
  } catch (error) {
    if (error instanceof PushEndpointValidationError) {
      ctx.reply.error('VALIDATION_ERROR', error.message);
    } else {
      throw error;
    }
  }
}

import { AttentionListParamsSchema, type ErrorCode } from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { ApprovalCoordinator } from '../../execution/approval-coordinator.js';

export interface AttentionHandlerContext {
  readonly conn: { readonly userId: string };
  readonly approvalCoordinator?: ApprovalCoordinator;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

export function handleAttentionList(ctx: AttentionHandlerContext): void {
  const params = ctx.reply.params(
    AttentionListParamsSchema,
    'Invalid attention.list params',
  );
  if (params === null) {
    return;
  }
  const items = ctx.approvalCoordinator
    ? ctx.approvalCoordinator.listPendingByUser(ctx.conn.userId)
    : [];
  ctx.reply.ok({ items });
}

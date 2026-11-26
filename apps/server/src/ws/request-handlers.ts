import type { DesktopHostDto, ErrorCode, WsReqFrame } from '@bots/protocol';
import {
  ChatApprovalResolveParamsSchema,
  ChatSendParamsSchema,
  ChatStopParamsSchema,
  ExecutionStatusGetParamsSchema,
  MachinesRemoveParamsSchema,
  MachinesToggleRemoteUseParamsSchema,
  SystemPingParamsSchema,
  ThreadsCreateParamsSchema,
  ThreadsDeleteParamsSchema,
  ThreadsListParamsSchema,
  ThreadsMessagesListParamsSchema,
  ThreadsSubscribeParamsSchema,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { WebSocket } from 'ws';
import type { ApprovalCoordinator } from '../execution/approval-coordinator.js';
import type { CloudSandboxManager } from '../execution/cloud-sandbox-manager.js';
import type { ExecutionTargetRouter } from '../execution/execution-target-router.js';
import type {
  ThreadOrchestrator,
} from '../orchestrator/thread-orchestrator.js';
import {
  ThreadBusyError,
  ThreadNotFoundError,
} from '../orchestrator/thread-errors.js';
import type {
  BotsRepository,
  DesktopHostRecord,
} from '../repositories/types.js';
import {
  sendError,
  sendFrame,
  type ActiveConnection,
  type WsConnectionRegistry,
} from './connection.js';
import { broadcastMachinesUpdated } from './machine-gateway.js';
import type { MachineCallCoordinator } from './machine-call-coordinator.js';
import type { MachineRegistry } from './machine-registry.js';

export interface RequestDeps {
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly orchestrator: ThreadOrchestrator;
  readonly cloudSandboxManager?: CloudSandboxManager;
  readonly executionTargetRouter?: ExecutionTargetRouter;
  readonly approvalCoordinator?: ApprovalCoordinator;
  readonly machineRegistry?: MachineRegistry;
  readonly machineCallCoordinator?: MachineCallCoordinator;
}

/** How the request being handled answers its caller. */
interface Reply {
  ok(data: unknown): void;
  error(code: ErrorCode, message: string, details?: unknown): void;
  /**
   * The request's params once they parse. Otherwise a `VALIDATION_ERROR`
   * carrying `message` is sent instead, and this is `null`.
   */
  params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
}

interface RequestContext extends RequestDeps {
  readonly conn: ActiveConnection;
  readonly reply: Reply;
}

type RequestHandler = (req: WsReqFrame, ctx: RequestContext) => Promise<void>;

const handlers: Record<string, RequestHandler> = {
  async 'system.ping'(req, { reply }) {
    const params = reply.params(SystemPingParamsSchema, 'Invalid ping params');
    if (!params) {
      return;
    }
    const serverTime = new Date().toISOString();
    reply.ok({ pong: true, ts: params.ts, serverTime });
  },

  async 'bots.list'(_, { conn, repository, reply }) {
    reply.ok({ bots: await repository.listBotsByUserId(conn.userId) });
  },

  async 'threads.list'(_, { conn, repository, reply }) {
    const params = reply.params(
      ThreadsListParamsSchema,
      'botId is required for threads.list',
    );
    if (!params) {
      return;
    }
    const bot = await repository.findBotByIdForUser(params.botId, conn.userId);
    if (!bot) {
      reply.error('NOT_FOUND', 'Bot not found');
      return;
    }
    const threads = await repository.listThreadsByBotId(
      params.botId,
      conn.userId,
    );
    reply.ok({ threads });
  },

  async 'threads.create'(_, { conn, repository, registry, reply }) {
    const params = reply.params(
      ThreadsCreateParamsSchema,
      'Invalid threads.create params',
    );
    if (!params) {
      return;
    }
    const created = await repository.createThread({
      botId: params.botId,
      userId: conn.userId,
      title: params.title,
    });
    if (!created) {
      reply.error('NOT_FOUND', 'Bot not found');
      return;
    }
    const threads = await repository.listThreadsByBotId(
      params.botId,
      conn.userId,
    );
    registry.broadcastToUser(conn.userId, 'threads.updated', {
      botId: params.botId,
      threads,
    });
    // `sdkSessionId` is the server's own bookkeeping, not part of the Thread.
    const { sdkSessionId: _sdkSessionId, ...thread } = created;
    reply.ok({ thread });
  },

  async 'threads.delete'(
    _,
    { conn, repository, registry, orchestrator, approvalCoordinator, reply },
  ) {
    const params = reply.params(
      ThreadsDeleteParamsSchema,
      'threadId is required for threads.delete',
    );
    if (!params) {
      return;
    }
    const deleted = await repository.softDeleteThread(
      params.threadId,
      conn.userId,
    );
    if (!deleted) {
      reply.error('NOT_FOUND', 'Thread not found');
      return;
    }
    approvalCoordinator?.invalidateThread(
      conn.userId,
      deleted.threadId,
      'Thread deleted',
    );
    await orchestrator.releaseLease(deleted.threadId);
    const threads = await repository.listThreadsByBotId(
      deleted.botId,
      conn.userId,
    );
    registry.broadcastToUser(conn.userId, 'threads.updated', {
      botId: deleted.botId,
      threads,
    });
    reply.ok({
      deleted: true,
      threadId: deleted.threadId,
      botId: deleted.botId,
    });
  },

  async 'threads.messages.list'(_, { conn, orchestrator, reply }) {
    const params = reply.params(
      ThreadsMessagesListParamsSchema,
      'threadId is required for threads.messages.list',
    );
    if (!params) {
      return;
    }
    const delivered = await orchestrator.deliverThreadMessages(
      params.threadId,
      conn.userId,
      (messages) => reply.ok({ threadId: params.threadId, messages }),
    );
    if (!delivered) {
      reply.error('NOT_FOUND', 'Thread not found');
    }
  },

  async 'chat.send'(_, { conn, orchestrator, reply }) {
    const params = reply.params(
      ChatSendParamsSchema,
      'Invalid chat.send params',
    );
    if (!params) {
      return;
    }
    reply.ok(
      await orchestrator.startChatTurn({ userId: conn.userId, ...params }),
    );
  },

  async 'chat.stop'(_, { conn, orchestrator, reply }) {
    const params = reply.params(
      ChatStopParamsSchema,
      'Invalid chat.stop params',
    );
    if (!params) {
      return;
    }
    reply.ok(
      await orchestrator.stopChatRun({ userId: conn.userId, ...params }),
    );
  },

  async 'chat.approval.resolve'(
    _,
    { conn, repository, approvalCoordinator, reply },
  ) {
    const params = reply.params(
      ChatApprovalResolveParamsSchema,
      'Invalid chat.approval.resolve params',
    );
    if (!params) {
      return;
    }
    const thread = await repository.findThreadByIdForUser(
      params.threadId,
      conn.userId,
    );
    if (!thread) {
      reply.error('NOT_FOUND', 'Thread not found');
      return;
    }
    if (!approvalCoordinator) {
      reply.ok({ resolved: false, approvalId: params.approvalId });
      return;
    }
    reply.ok(
      approvalCoordinator.resolveApproval({
        userId: conn.userId,
        threadId: params.threadId,
        runId: params.runId,
        approvalId: params.approvalId,
        decision: params.decision,
      }),
    );
  },

  async 'threads.subscribe'(_, { conn, orchestrator, reply }) {
    const params = reply.params(
      ThreadsSubscribeParamsSchema,
      'Invalid threads.subscribe params',
    );
    if (!params) {
      return;
    }
    await orchestrator.subscribeThread(
      { userId: conn.userId, ...params },
      (result, frames) => {
        // One synchronous pass: the response and its replayed frames go out in
        // order, ahead of any live event published for the run afterwards.
        reply.ok(result);
        for (const frame of frames) {
          sendFrame(conn.socket, frame);
        }
      },
    );
  },

  async 'execution.status.get'(
    _,
    { conn, cloudSandboxManager, executionTargetRouter, reply },
  ) {
    const params = reply.params(
      ExecutionStatusGetParamsSchema,
      'Invalid execution.status.get params',
    );
    if (!params) {
      return;
    }
    if (executionTargetRouter) {
      const result = await executionTargetRouter.getStatusForUser(
        conn.userId,
        params.botId,
      );
      reply.ok(result);
      return;
    }
    const status = cloudSandboxManager
      ? await cloudSandboxManager.getExecutionTargetStatus(conn.userId)
      : {
          kind: 'cloud_sandbox' as const,
          status: 'uninitialized' as const,
          label: 'Personal Cloud Sandbox',
        };
    reply.ok({ status, cloudSandboxStatus: status });
  },

  async 'machines.list'(_, { conn, repository, machineRegistry, reply }) {
    const records = await repository.listDesktopHostsByUserId(conn.userId);
    const machines = records.map((record) =>
      toDesktopHostDto(record, machineRegistry),
    );
    reply.ok({ machines });
  },

  async 'machines.toggleRemoteUse'(_, ctx) {
    const {
      conn,
      repository,
      machineRegistry,
      machineCallCoordinator,
      approvalCoordinator,
      reply,
    } = ctx;
    const params = reply.params(
      MachinesToggleRemoteUseParamsSchema,
      'Invalid machines.toggleRemoteUse params',
    );
    if (!params) {
      return;
    }
    const updated = await repository.updateDesktopHostRemoteUse(
      conn.userId,
      params.machineId,
      params.enabled,
    );
    if (!updated) {
      reply.error('NOT_FOUND', 'Machine not found');
      return;
    }
    machineRegistry?.sendToMachine(conn.userId, params.machineId, {
      type: 'machine.remoteUse.updated',
      machineId: params.machineId,
      remoteUseEnabled: updated.remoteUseEnabled,
    });
    if (!updated.remoteUseEnabled) {
      machineCallCoordinator?.abortMachineCalls(conn.userId, params.machineId, {
        reason: 'Remote use disabled by client',
        sendCancel: true,
      });
      approvalCoordinator?.invalidateMachine(
        conn.userId,
        params.machineId,
        'Remote use disabled by client',
      );
    }
    await notifyMachineStateChanged(ctx);
    reply.ok({ machine: toDesktopHostDto(updated, machineRegistry) });
  },

  async 'machines.remove'(
    _,
    {
      conn,
      repository,
      registry,
      machineRegistry,
      approvalCoordinator,
      executionTargetRouter,
      reply,
    },
  ) {
    const params = reply.params(
      MachinesRemoveParamsSchema,
      'Invalid machines.remove params',
    );
    if (!params) {
      return;
    }
    if (machineRegistry?.isOnline(conn.userId, params.machineId)) {
      reply.error(
        'CONFLICT',
        'Machine is currently online. Quit or sign out on that desktop host before removing it.',
      );
      return;
    }
    const deleted = await repository.deleteDesktopHost(
      conn.userId,
      params.machineId,
    );
    if (!deleted) {
      reply.error('NOT_FOUND', 'Machine not found');
      return;
    }
    approvalCoordinator?.invalidateMachine(
      conn.userId,
      params.machineId,
      'Machine removed',
    );
    if (machineRegistry) {
      await broadcastMachinesUpdated(
        conn.userId,
        repository,
        machineRegistry,
        registry,
      );
    }
    await executionTargetRouter?.broadcastStatus(conn.userId);
    reply.ok({ removed: true as const, machineId: params.machineId });
  },
};

/**
 * Handles one request frame. Errors a client can act on are answered; the rest
 * propagate.
 */
export async function handleReqFrame(
  req: WsReqFrame,
  conn: ActiveConnection,
  deps: RequestDeps,
): Promise<void> {
  const reply = createReply(conn.socket, req);
  try {
    await (handlers[req.method] ?? rejectUnknownMethod)(req, {
      ...deps,
      conn,
      reply,
    });
  } catch (err) {
    if (err instanceof ThreadNotFoundError) {
      reply.error('NOT_FOUND', 'Thread not found');
    } else if (err instanceof ThreadBusyError) {
      reply.error(
        'THREAD_BUSY',
        'A reply is still in progress for this thread. ' +
          'Stop it or wait for it to finish.',
        { threadId: err.threadId, activeRunId: err.activeRunId },
      );
    } else {
      throw err;
    }
  }
}

async function rejectUnknownMethod(
  req: WsReqFrame,
  { reply }: Pick<RequestContext, 'reply'>,
): Promise<void> {
  reply.error('NOT_FOUND', `Unknown method: ${req.method}`);
}

async function notifyMachineStateChanged(ctx: RequestContext): Promise<void> {
  if (ctx.machineRegistry) {
    await broadcastMachinesUpdated(
      ctx.conn.userId,
      ctx.repository,
      ctx.machineRegistry,
      ctx.registry,
    );
  }
  await ctx.executionTargetRouter?.broadcastStatus(ctx.conn.userId);
}

function toDesktopHostDto(
  record: DesktopHostRecord,
  machineRegistry?: MachineRegistry,
): DesktopHostDto {
  if (machineRegistry) {
    return machineRegistry.toDto(record);
  }
  const { userId: _userId, ...rest } = record;
  return { ...rest, online: false };
}

function createReply(socket: WebSocket, req: WsReqFrame): Reply {
  return {
    ok: (data) =>
      sendFrame(socket, { type: 'res', id: req.id, ok: true, data }),
    error: (code, message, details) =>
      sendError(socket, req.id, code, message, details),
    params: (schema, message) => {
      const parsed = schema.safeParse(req.params ?? {});
      if (!parsed.success) {
        sendError(socket, req.id, 'VALIDATION_ERROR', message);
        return null;
      }
      return parsed.data;
    },
  };
}

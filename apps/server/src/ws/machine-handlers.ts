import {
  MachinesRemoveParamsSchema,
  MachinesToggleRemoteUseParamsSchema,
  type DesktopHostDto,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import { broadcastUserChannels } from '../channels/channel-broadcast.js';
import type { ApprovalCoordinator } from '../execution/approval-coordinator.js';
import type { ExecutionTargetRouter } from '../execution/execution-target-router.js';
import type {
  BotsRepository,
  DesktopHostRecord,
} from '../repositories/types.js';
import type { WsConnectionRegistry } from './connection.js';
import type { MachineCallCoordinator } from './machine-call-coordinator.js';
import {
  broadcastMachinesUpdated,
  deleteDesktopHostAndDetectBindings,
} from './machine-gateway.js';
import type { MachineRegistry } from './machine-registry.js';

export interface MachineHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly machineRegistry?: MachineRegistry;
  readonly machineCallCoordinator?: MachineCallCoordinator;
  readonly approvalCoordinator?: ApprovalCoordinator;
  readonly executionTargetRouter?: ExecutionTargetRouter;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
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

async function notifyMachineStateChanged(
  ctx: MachineHandlerContext,
): Promise<void> {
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

export async function handleMachinesList(
  ctx: MachineHandlerContext,
): Promise<void> {
  const records = await ctx.repository.listDesktopHostsByUserId(
    ctx.conn.userId,
  );
  const machines = records.map((record) =>
    toDesktopHostDto(record, ctx.machineRegistry),
  );
  ctx.reply.ok({ machines });
}

export async function handleMachinesToggleRemoteUse(
  ctx: MachineHandlerContext,
): Promise<void> {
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
}

export async function handleMachinesRemove(
  ctx: MachineHandlerContext,
): Promise<void> {
  const {
    conn,
    repository,
    registry,
    machineRegistry,
    machineCallCoordinator,
    approvalCoordinator,
    executionTargetRouter,
    reply,
  } = ctx;
  const params = reply.params(
    MachinesRemoveParamsSchema,
    'Invalid machines.remove params',
  );
  if (!params) {
    return;
  }
  const activeConn = machineRegistry?.getConnection(
    conn.userId,
    params.machineId,
  );
  let deleted = false;
  let hadPinnedBinding = false;
  if (!activeConn) {
    machineRegistry?.bumpRevokeEpoch(conn.userId, params.machineId);
    const result = await deleteDesktopHostAndDetectBindings(
      repository,
      conn.userId,
      params.machineId,
    );
    deleted = result.deleted;
    hadPinnedBinding = result.hadPinnedBinding;
    if (!deleted) {
      reply.error('NOT_FOUND', 'Machine not found');
      return;
    }
  }
  const removalReason = 'Desktop host removed';
  machineCallCoordinator?.abortMachineCalls(conn.userId, params.machineId, {
    reason: removalReason,
    sendCancel: true,
  });
  approvalCoordinator?.invalidateMachine(
    conn.userId,
    params.machineId,
    removalReason,
  );
  let deletedInBeforeRelease = false;
  await machineRegistry?.revokeMachine(conn.userId, params.machineId, {
    code: 4001,
    reason: removalReason,
    beforeRelease: activeConn
      ? async () => {
          deletedInBeforeRelease = true;
          const result = await deleteDesktopHostAndDetectBindings(
            repository,
            conn.userId,
            params.machineId,
          );
          deleted = result.deleted;
          hadPinnedBinding = result.hadPinnedBinding;
        }
      : undefined,
  });
  if (activeConn && !deletedInBeforeRelease) {
    const result = await deleteDesktopHostAndDetectBindings(
      repository,
      conn.userId,
      params.machineId,
    );
    deleted = result.deleted;
    hadPinnedBinding = result.hadPinnedBinding;
  }
  if (machineRegistry) {
    await broadcastMachinesUpdated(
      conn.userId,
      repository,
      machineRegistry,
      registry,
    );
  }
  if (deleted && hadPinnedBinding) {
    await broadcastUserChannels(repository, registry, conn.userId);
  }
  await executionTargetRouter?.broadcastStatus(conn.userId);
  reply.ok({ removed: true as const, machineId: params.machineId });
}

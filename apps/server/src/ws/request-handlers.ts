import type { ErrorCode, WsReqFrame } from '@bots/protocol';
import {
  BrowserLiveOpenParamsSchema, ChatApprovalResolveParamsSchema, ChatMessagesListParamsSchema,
  ChatPendingInterruptParamsSchema, ChatSendParamsSchema, ChatStopParamsSchema,
  ChatSubscribeParamsSchema, ExecutionStatusGetParamsSchema, GroupsCreateParamsSchema,
  GroupsDeleteParamsSchema, GroupsUpdateParamsSchema, SystemPingParamsSchema,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { WebSocket } from 'ws';
import { purgeAttachmentsForScope } from '../attachments/cleanup.js';
import type { AttachmentStorage } from '../attachments/types.js';
import type { ApprovalCoordinator } from '../execution/approval-coordinator.js';
import { BrowserLiveError, type BrowserLiveSessionManager } from '../execution/browser-live-session-manager.js';
import type { CloudSandboxManager } from '../execution/cloud-sandbox-manager.js';
import type { ExecutionTargetRouter } from '../execution/execution-target-router.js';
import { deleteGroupMessages } from '../orchestrator/group-history.js';
import type { SessionOrchestrator } from '../orchestrator/session-orchestrator.js';
import { InvalidAttachmentError, InvalidTurnOverrideError, SessionBusyError, SessionNotFoundError } from '../orchestrator/session-errors.js';
import type { MemoryProvider } from '../memory/types.js';
import type { PushService } from '../push/index.js';
import {
  InvalidGroupMembersError,
  type BotsRepository,
} from '../repositories/types.js';
import { captureChannelBroadcastOnChange } from '../channels/channel-broadcast.js';
import type { ChannelBridge } from '../channels/channel-bridge.js';
import type { ChannelManager } from '../channels/channel-manager.js';
import type { TelegramClient } from '../channels/telegram-client.js';
import {
  captureRoutineBroadcastOnChange,
  type RoutineRuntimeConfig,
} from '../routines/routine-broadcast.js';
import { broadcastDigestSettingsIfChanged, type DigestRuntimeConfig } from '../routines/digest-wiring.js';
import type { RoutineScheduler } from '../routines/routine-scheduler.js';
import type { ConnectorOAuthService } from '../connectors/oauth-service.js';
import {
  handleBotsSetConnectors,
  handleConnectorsCreate,
  handleConnectorsDelete,
  handleConnectorsList,
  handleConnectorsOAuthRevoke,
  handleConnectorsOAuthStart,
  handleConnectorsTest,
  handleConnectorsUpdate,
} from './connector-handlers.js';
import {
  handleChannelsBindingsDelete,
  handleChannelsBindingsUpdate,
  handleChannelsCreate,
  handleChannelsDelete,
  handleChannelsList,
  handleChannelsPairingCreate,
  handleChannelsTest,
  handleChannelsUpdate,
} from './channel-handlers.js';
import {
  handleArtifactsDelete,
  handleArtifactsGet,
  handleArtifactsList,
  handleArtifactsPin,
  handleArtifactsShareCreate,
  handleArtifactsShareGet,
  handleArtifactsShareRevoke,
  handleArtifactsStateGet,
  handleArtifactsStatePatch,
} from './artifact-handlers.js';
import {
  handleMemoriesDelete,
  handleMemoriesList,
  handleMemoriesUpdate,
} from './memory-handlers.js';
import {
  handleRoutinesDelete,
  handleRoutinesList,
  handleRoutinesRotateWebhookToken,
  handleRoutinesRunNow,
  handleRoutinesToggle,
  handleRoutinesWriteGuardSet,
} from './routine-handlers.js';
import type { SkillDraftGenerator } from '../skills/skill-drafter.js';
import { skillRequestHandlers } from './skill-handlers.js';
import {
  handleListingsGet,
  handleListingsInstall,
  handleListingsList,
  handleListingsPreview,
  handleListingsPublish,
  handleListingsUnpublish,
} from './listing-handlers.js';
import { handleActivityList } from './handlers/activity.js';
import { handleAttentionList } from './handlers/attention.js';
import { digestRequestHandlers } from './handlers/digest.js';
import { sessionsArchiveRequestHandlers } from './handlers/sessions-archive.js';
import { sessionsSearchRequestHandlers } from './handlers/sessions-search.js';
import { secretRequestHandlers } from './secret-handlers.js';
import {
  handlePushStatus,
  handlePushSubscribe,
  handlePushUnsubscribe,
} from './handlers/push.js';
import {
  handleMachinesList,
  handleMachinesRemove,
  handleMachinesToggleRemoteUse,
} from './machine-handlers.js';
import {
  sendError,
  sendFrame,
  type ActiveConnection,
  type WsConnectionRegistry,
} from './connection.js';
import type { MachineCallCoordinator } from './machine-call-coordinator.js';
import type { MachineRegistry } from './machine-registry.js';

export interface RequestDeps {
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly orchestrator: SessionOrchestrator;
  readonly cloudSandboxManager?: CloudSandboxManager;
  readonly executionTargetRouter?: ExecutionTargetRouter;
  readonly approvalCoordinator?: ApprovalCoordinator;
  readonly browserLiveSessionManager?: BrowserLiveSessionManager;
  readonly machineRegistry?: MachineRegistry;
  readonly machineCallCoordinator?: MachineCallCoordinator;
  readonly connectorEncryptionKey?: Buffer;
  readonly secretEncryptionKey?: Buffer;
  readonly connectorOAuthService?: ConnectorOAuthService;
  readonly memoryProvider?: MemoryProvider;
  readonly attachmentStorage?: AttachmentStorage;
  readonly routineScheduler?: RoutineScheduler;
  readonly routineRuntime?: RoutineRuntimeConfig;
  readonly digestRuntime?: DigestRuntimeConfig;
  readonly pushService?: PushService;
  readonly buildArtifactShareUrlForToken?: (token: string) => string;
  readonly telegramClient?: TelegramClient;
  readonly channelBridge?: ChannelBridge;
  readonly channelManager?: ChannelManager;
  readonly skillDraftGenerator?: SkillDraftGenerator;
  readonly skillDraftTimeoutMs?: number;
  readonly allowInsecureLocalhost?: boolean;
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

  async 'groups.list'(_, { conn, repository, reply }) {
    reply.ok({ groups: await repository.listGroupsByUserId(conn.userId) });
  },

  async 'groups.create'(_, { conn, repository, registry, reply }) {
    const params = reply.params(
      GroupsCreateParamsSchema,
      'Invalid groups.create params',
    );
    if (!params) {
      return;
    }
    try {
      const group = await repository.createGroup({
        userId: conn.userId,
        name: params.name,
        description: params.description,
        memberBotIds: params.memberBotIds,
      });
      registry.broadcastToUser(conn.userId, 'groups.created', { group });
      reply.ok({ group });
    } catch (err) {
      if (err instanceof InvalidGroupMembersError) {
        reply.error('VALIDATION_ERROR', err.message);
        return;
      }
      throw err;
    }
  },

  async 'groups.update'(_, { conn, repository, registry, reply }) {
    const params = reply.params(
      GroupsUpdateParamsSchema,
      'Invalid groups.update params',
    );
    if (!params) {
      return;
    }
    try {
      const group = await repository.updateGroup(params.groupId, conn.userId, {
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.description !== undefined
          ? { description: params.description }
          : {}),
        ...(params.memberBotIds !== undefined
          ? { memberBotIds: params.memberBotIds }
          : {}),
      });
      if (!group) {
        reply.error('NOT_FOUND', 'Group not found');
        return;
      }
      registry.broadcastToUser(conn.userId, 'groups.updated', { group });
      reply.ok({ group });
    } catch (err) {
      if (err instanceof InvalidGroupMembersError) {
        reply.error('VALIDATION_ERROR', err.message);
        return;
      }
      throw err;
    }
  },

  async 'groups.delete'(
    _,
    {
      conn,
      repository,
      registry,
      orchestrator,
      attachmentStorage,
      routineRuntime,
      digestRuntime,
      reply,
    },
  ) {
    const params = reply.params(
      GroupsDeleteParamsSchema,
      'Invalid groups.delete params',
    );
    if (!params) {
      return;
    }
    const existing = await repository.findGroupByIdForUser(
      params.groupId,
      conn.userId,
    );
    if (!existing) {
      reply.error('NOT_FOUND', 'Group not found');
      return;
    }
    await orchestrator.releaseLease(params.groupId, conn.userId);
    const notifyRoutinesIfChanged = await captureRoutineBroadcastOnChange(
      repository,
      registry,
      conn.userId,
      routineRuntime?.buildWebhookUrlForId,
    );
    const notifyChannelsIfChanged = await captureChannelBroadcastOnChange(
      repository,
      registry,
      conn.userId,
    );
    const beforeDigest = await repository.digest.getByUserId(conn.userId);
    const deleted = await repository.deleteGroup(params.groupId, conn.userId);
    if (!deleted) {
      reply.error('NOT_FOUND', 'Group not found');
      return;
    }
    await deleteGroupMessages(repository, params.groupId);
    if (attachmentStorage) {
      await purgeAttachmentsForScope('group', params.groupId, {
        repository,
        attachmentStorage,
      });
    }
    registry.broadcastToUser(conn.userId, 'groups.deleted', {
      groupId: params.groupId,
    });
    await notifyRoutinesIfChanged();
    await notifyChannelsIfChanged();
    await broadcastDigestSettingsIfChanged({ repository, registry, schedulerEnabled: digestRuntime?.schedulerEnabled }, conn.userId, beforeDigest);
    reply.ok({ deleted: true as const, groupId: params.groupId });
  },

  async 'chat.messages.list'(_, { conn, orchestrator, reply }) {
    const params = reply.params(
      ChatMessagesListParamsSchema,
      'sessionId is required for chat.messages.list',
    );
    if (!params) {
      return;
    }
    const delivered = await orchestrator.deliverSessionMessages(
      params.sessionId,
      conn.userId,
      (messages) => reply.ok({ sessionId: params.sessionId, messages }),
    );
    if (!delivered) {
      reply.error('NOT_FOUND', 'Session not found');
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
      await orchestrator.startChatTurn({ userId: conn.userId, ...params, autoUnarchive: true }),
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

  async 'chat.pending.interrupt'(_, { conn, orchestrator, reply }) {
    const params = reply.params(
      ChatPendingInterruptParamsSchema,
      'Invalid chat.pending.interrupt params',
    );
    if (!params) {
      return;
    }
    reply.ok(
      await orchestrator.interruptAndSendPending({
        userId: conn.userId,
        sessionId: params.sessionId,
      }),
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
    const sessionExists =
      (await repository.findBotByIdForUser(params.sessionId, conn.userId)) !==
        null ||
      (await repository.findGroupByIdForUser(params.sessionId, conn.userId)) !==
        null;
    if (!sessionExists) {
      reply.error('NOT_FOUND', 'Session not found');
      return;
    }
    if (!approvalCoordinator) {
      reply.ok({ resolved: false, approvalId: params.approvalId });
      return;
    }
    reply.ok(
      approvalCoordinator.resolveApproval({
        userId: conn.userId,
        sessionId: params.sessionId,
        runId: params.runId,
        approvalId: params.approvalId,
        decision: params.decision,
      }),
    );
  },

  async 'chat.subscribe'(_, { conn, orchestrator, reply }) {
    const params = reply.params(
      ChatSubscribeParamsSchema,
      'Invalid chat.subscribe params',
    );
    if (!params) {
      return;
    }
    await orchestrator.subscribeSession(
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

  async 'browserLive.open'(
    _,
    { conn, browserLiveSessionManager, reply },
  ) {
    const params = reply.params(
      BrowserLiveOpenParamsSchema,
      'Invalid browserLive.open params',
    );
    if (!params) {
      return;
    }
    if (!browserLiveSessionManager) {
      reply.error('NOT_FOUND', 'Browser live view is not enabled.');
      return;
    }
    try {
      const result = browserLiveSessionManager.openSession({
        userId: conn.userId,
        authSessionId: conn.sessionId,
        threadId: params.threadId,
        approvalId: params.approvalId,
        mode: params.mode,
      });
      reply.ok(result);
    } catch (err) {
      if (err instanceof BrowserLiveError) {
        reply.error(err.code, err.message);
        return;
      }
      throw err;
    }
  },

  'machines.list': (_req, ctx) => handleMachinesList(ctx),
  'machines.toggleRemoteUse': (_req, ctx) => handleMachinesToggleRemoteUse(ctx),
  'machines.remove': (_req, ctx) => handleMachinesRemove(ctx),
  'connectors.list': (_req, ctx) => handleConnectorsList(ctx),
  'connectors.create': (_req, ctx) => handleConnectorsCreate(ctx),
  'connectors.update': (_req, ctx) => handleConnectorsUpdate(ctx),
  'connectors.delete': (_req, ctx) => handleConnectorsDelete(ctx),
  'connectors.test': (_req, ctx) => handleConnectorsTest(ctx),
  'connectors.oauth.start': (_req, ctx) => handleConnectorsOAuthStart(ctx),
  'connectors.oauth.revoke': (_req, ctx) => handleConnectorsOAuthRevoke(ctx),
  'bots.setConnectors': (_req, ctx) => handleBotsSetConnectors(ctx),
  'memories.list': (_req, ctx) => handleMemoriesList(ctx),
  'memories.delete': (_req, ctx) => handleMemoriesDelete(ctx),
  'memories.update': (_req, ctx) => handleMemoriesUpdate(ctx),
  'artifacts.list': (_req, ctx) => handleArtifactsList(ctx),
  'artifacts.get': (_req, ctx) => handleArtifactsGet(ctx),
  'artifacts.pin': (_req, ctx) => handleArtifactsPin(ctx),
  'artifacts.delete': (_req, ctx) => handleArtifactsDelete(ctx),
  'artifacts.state.get': (_req, ctx) => handleArtifactsStateGet(ctx),
  'artifacts.state.patch': (_req, ctx) => handleArtifactsStatePatch(ctx),
  'artifacts.share.get': (_req, ctx) => handleArtifactsShareGet(ctx),
  'artifacts.share.create': (_req, ctx) => handleArtifactsShareCreate(ctx),
  'artifacts.share.revoke': (_req, ctx) => handleArtifactsShareRevoke(ctx),
  ...skillRequestHandlers,
  'listings.list': (_req, ctx) => handleListingsList(ctx),
  'listings.get': (_req, ctx) => handleListingsGet(ctx),
  'listings.preview': (_req, ctx) => handleListingsPreview(ctx),
  'listings.publish': (_req, ctx) => handleListingsPublish(ctx),
  'listings.unpublish': (_req, ctx) => handleListingsUnpublish(ctx),
  'listings.install': (_req, ctx) => handleListingsInstall(ctx),
  'routines.list': (_req, ctx) => handleRoutinesList(ctx),
  'routines.toggle': (_req, ctx) => handleRoutinesToggle(ctx),
  'routines.runNow': (_req, ctx) => handleRoutinesRunNow(ctx),
  'routines.rotateWebhookToken': (_req, ctx) =>
    handleRoutinesRotateWebhookToken(ctx),
  'routines.delete': (_req, ctx) => handleRoutinesDelete(ctx),
  'routines.writeGuard.set': (_req, ctx) => handleRoutinesWriteGuardSet(ctx),
  'attention.list': async (_req, ctx) => { handleAttentionList(ctx); },
  'activity.list': (_req, ctx) => handleActivityList(ctx),
  'push.status': (_req, ctx) => handlePushStatus(ctx),
  'push.subscribe': (_req, ctx) => handlePushSubscribe(ctx),
  'push.unsubscribe': (_req, ctx) => handlePushUnsubscribe(ctx),
  'channels.list': (_req, ctx) => handleChannelsList(ctx),
  'channels.create': (_req, ctx) => handleChannelsCreate(ctx),
  'channels.update': (_req, ctx) => handleChannelsUpdate(ctx),
  'channels.delete': (_req, ctx) => handleChannelsDelete(ctx),
  'channels.test': (_req, ctx) => handleChannelsTest(ctx),
  'channels.pairing.create': (_req, ctx) => handleChannelsPairingCreate(ctx),
  'channels.bindings.update': (_req, ctx) => handleChannelsBindingsUpdate(ctx),
  'channels.bindings.delete': (_req, ctx) => handleChannelsBindingsDelete(ctx),
  ...digestRequestHandlers,
  ...sessionsArchiveRequestHandlers,
  ...sessionsSearchRequestHandlers,
  ...secretRequestHandlers,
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
    if (err instanceof SessionNotFoundError) {
      reply.error('NOT_FOUND', 'Session not found');
    } else if (err instanceof InvalidAttachmentError || err instanceof InvalidTurnOverrideError) {
      reply.error('VALIDATION_ERROR', err.message);
    } else if (err instanceof SessionBusyError) {
      reply.error(
        'SESSION_BUSY',
        'A reply is still in progress for this session. ' +
          'Stop it or wait for it to finish.',
        { sessionId: err.sessionId, activeRunId: err.activeRunId },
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

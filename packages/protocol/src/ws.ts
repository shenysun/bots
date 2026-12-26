import { z } from 'zod';
import {
  BotDtoSchema,
  ChatMessageDtoSchema,
  DesktopHostDtoSchema,
  ExecutionApprovalDecisionSchema,
  ExecutionApprovalOutcomeSchema,
  ExecutionTargetStatusSchema,
  GroupDtoSchema,
  ModelTierStatusesSchema,
  SubagentTaskProjectionSchema,
  ToolCallProjectionSchema,
  UserDtoSchema,
} from './domain.js';
import type {
  ArtifactsDeleteParamsSchema,
  ArtifactsDeleteResultSchema,
  ArtifactsDeletedPayloadSchema,
  ArtifactsGetParamsSchema,
  ArtifactsGetResultSchema,
  ArtifactsListParamsSchema,
  ArtifactsListResultSchema,
  ArtifactsPinParamsSchema,
  ArtifactsPinResultSchema,
  ArtifactsUpdatedPayloadSchema,
} from './artifacts.js';
import type {
  MemoriesDeleteParamsSchema,
  MemoriesDeleteResultSchema,
  MemoriesListParamsSchema,
  MemoriesListResultSchema,
  MemoriesUpdatedPayloadSchema,
  MemoriesUpdateParamsSchema,
  MemoriesUpdateResultSchema,
} from './memories.js';
import type {
  SkillsDeleteParamsSchema,
  SkillsDeleteResultSchema,
  SkillsListResultSchema,
  SkillsUpdatedPayloadSchema,
} from './skills.js';
import type {
  BotsSetConnectorsParamsSchema,
  BotsSetConnectorsResultSchema,
  ConnectorsCreateParamsSchema,
  ConnectorsCreateResultSchema,
  ConnectorsDeleteParamsSchema,
  ConnectorsDeleteResultSchema,
  ConnectorsListResultSchema,
  ConnectorsOAuthCompletedPayloadSchema,
  ConnectorsOAuthRevokeParamsSchema,
  ConnectorsOAuthRevokeResultSchema,
  ConnectorsOAuthStartParamsSchema,
  ConnectorsOAuthStartResultSchema,
  ConnectorsTestParamsSchema,
  ConnectorsTestResultSchema,
  ConnectorsSetupRequestedPayloadSchema,
  ConnectorsUpdatedPayloadSchema,
  ConnectorsUpdateParamsSchema,
  ConnectorsUpdateResultSchema,
} from './connectors-ws.js';
import { ProtocolErrorSchema } from './errors.js';
import type {
  ChatProgressPayloadSchema,
  ChatRelayStepPayloadSchema,
  ChatRunCancelledPayloadSchema,
  ChatRunCompletedPayloadSchema,
  ChatRunFailedPayloadSchema,
  ChatRunStartedPayloadSchema,
  ChatSubagentUpdatedPayloadSchema,
  ChatTextDeltaPayloadSchema,
  ChatThinkingDeltaPayloadSchema,
  ChatToolApprovalRequestedPayloadSchema,
  ChatToolApprovalResolvedPayloadSchema,
  ChatToolCompletedPayloadSchema,
  ChatToolStartedPayloadSchema,
} from './chat-events.js';
import {
  ChatPendingInterruptParamsSchema,
  ChatPendingInterruptResultSchema,
  ChatPendingUpdatedPayloadSchema,
  PendingChatMessageSchema,
} from './chat-pending.js';
import type { ArtifactStateWsEventMap, ArtifactStateWsMethodMap } from './artifact-state.js';
import type { ArtifactSharesWsMethodMap } from './artifact-shares.js';
import type { ChannelsWsEventMap, ChannelsWsMethodMap } from './channels.js';
import type { RoutinesWsEventMap, RoutinesWsMethodMap } from './routines.js';
import type { ListingsWsMethodMap } from './listings.js';
import type { BrowserLiveWsMethodMap } from './browser-live.js';
import type { ActivityWsEventMap, ActivityWsMethodMap } from './activity.js';
import type { DigestWsEventMap, DigestWsMethodMap } from './digest.js';
import type { SessionsWsMethodMap } from './sessions.js';

export * from './channels.js';
export * from './chat-events.js';
export * from './chat-pending.js';
export * from './connectors-ws.js';
export * from './routines.js';
export * from './listings.js';
export * from './browser-live.js';
export * from './activity.js';
export * from './digest.js';

export const WsReqFrameSchema = z.object({
  type: z.literal('req'),
  id: z.string().min(1),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

export type WsReqFrame = z.infer<typeof WsReqFrameSchema>;

export const WsResFrameSchema = z.object({
  type: z.literal('res'),
  id: z.string().min(1),
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: ProtocolErrorSchema.optional(),
});

export type WsResFrame = z.infer<typeof WsResFrameSchema>;

export const WsEventFrameSchema = z.object({
  type: z.literal('event'),
  event: z.string().min(1),
  seq: z.number().int().nonnegative().optional(),
  payload: z.unknown(),
});

export type WsEventFrame = z.infer<typeof WsEventFrameSchema>;

export const WsFrameSchema = z.discriminatedUnion('type', [
  WsReqFrameSchema,
  WsResFrameSchema,
  WsEventFrameSchema,
]);

export type WsFrame = z.infer<typeof WsFrameSchema>;

// Typed RPC Method Params & Results
export const SystemPingParamsSchema = z.object({
  ts: z.number(),
});

export const SystemPingResultSchema = z.object({
  pong: z.literal(true),
  ts: z.number(),
  serverTime: z.string(),
});

export const BotsListParamsSchema = z.object({}).optional();

export const BotsListResultSchema = z.object({
  bots: z.array(BotDtoSchema),
});

export const GroupsListParamsSchema = z.object({}).optional();

export const GroupsListResultSchema = z.object({
  groups: z.array(GroupDtoSchema),
});

export const GroupsCreateParamsSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  memberBotIds: z.array(z.string().trim().min(1)).min(1).max(20),
});

export const GroupsCreateResultSchema = z.object({
  group: GroupDtoSchema,
});

export const GroupsUpdateParamsSchema = z.object({
  groupId: z.string().trim().min(1),
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  memberBotIds: z.array(z.string().trim().min(1)).min(1).max(20).optional(),
});

export const GroupsUpdateResultSchema = z.object({
  group: GroupDtoSchema,
});

export const GroupsDeleteParamsSchema = z.object({
  groupId: z.string().trim().min(1),
});

export const GroupsDeleteResultSchema = z.object({
  deleted: z.literal(true),
  groupId: z.string().min(1),
});

export const ChatMessagesListParamsSchema = z.object({
  sessionId: z.string().min(1),
});

export const ChatMessagesListResultSchema = z.object({
  sessionId: z.string().min(1),
  messages: z.array(ChatMessageDtoSchema),
});

/**
 * `clientMessageId` makes a send idempotent: resending the same id on the
 * same Session returns the original run instead of starting (or rejecting)
 * another.
 */
export const ChatSendParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    content: z.string().trim().max(32_000),
    attachmentIds: z.array(z.string().trim().min(1)).max(100).optional(),
    clientMessageId: z.string().trim().min(1).max(128).optional(),
    mentionBotIds: z.array(z.string().trim().min(1)).max(20).optional(),
    mentionAll: z.boolean().optional(),
    clientTimezone: z.string().trim().min(1).max(100).optional(),
  })
  .refine(
    (val) =>
      val.content.length > 0 ||
      (val.attachmentIds !== undefined && val.attachmentIds.length > 0),
    {
      message: 'Either content or at least one attachment is required',
      path: ['content'],
    },
  );

export const ChatSendResultSchema = z.object({
  runId: z.string().min(1).nullable(),
  sessionId: z.string().min(1),
  deduplicated: z.boolean().optional(),
  queued: z.boolean().optional(),
  pendingMessage: PendingChatMessageSchema.optional(),
});

export const ExecutionStatusGetParamsSchema = z.object({
  botId: z.string().trim().min(1).max(64).optional(),
});

export const ExecutionStatusGetResultSchema = z.object({
  status: ExecutionTargetStatusSchema,
  cloudSandboxStatus: ExecutionTargetStatusSchema.optional(),
});

export const MachinesListParamsSchema = z.object({}).optional();

export const MachinesListResultSchema = z.object({
  machines: z.array(DesktopHostDtoSchema),
});

export const MachinesToggleRemoteUseParamsSchema = z.object({
  machineId: z.string().trim().min(1).max(64),
  enabled: z.boolean(),
});

export const MachinesToggleRemoteUseResultSchema = z.object({
  machine: DesktopHostDtoSchema,
});

export const MachinesRemoveParamsSchema = z.object({
  machineId: z.string().trim().min(1).max(64),
});

export const MachinesRemoveResultSchema = z.object({
  removed: z.literal(true),
  machineId: z.string().min(1).max(64),
});

/** Stops the active run of a Session; `runId` pins the stop to one run. */
export const ChatStopParamsSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1).optional(),
});

/**
 * `stopped: false` with `runId: null` is the idempotent answer when nothing
 * is left to stop.
 */
export const ChatStopResultSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().nullable(),
  stopped: z.boolean(),
});

export const ChatApprovalResolveParamsSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  runId: z.string().trim().min(1).max(128),
  approvalId: z.string().trim().min(1).max(128),
  decision: ExecutionApprovalDecisionSchema,
});

export const ChatApprovalResolveResultSchema = z.object({
  resolved: z.boolean(),
  approvalId: z.string().min(1),
  outcome: ExecutionApprovalOutcomeSchema.optional(),
});

/**
 * Attaches a connection to a Session's run stream. The cursor (`runId` +
 * `afterSeq`) names the last event the caller has already applied. Run-scoped
 * events carry a per-run `seq` on the event frame that increases by one from
 * the first event of the run.
 */
export const ChatSubscribeParamsSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1).optional(),
  afterSeq: z.number().int().nonnegative().optional(),
});

export const ChatRunStatusSchema = z.enum([
  'running',
  'completed',
  'cancelled',
  'failed',
]);

export type ChatRunStatus = z.infer<typeof ChatRunStatusSchema>;

/** Full in-memory state of an active run, as of `seq`. */
export const ChatRunSnapshotSchema = z.object({
  runId: z.string().min(1),
  botId: z.string().min(1),
  userMessage: ChatMessageDtoSchema,
  status: z.enum(['thinking', 'streaming']),
  thinking: z.string(),
  statusText: z.string().optional(),
  content: z.string(),
  toolCalls: z.array(ToolCallProjectionSchema),
  subagents: z.array(SubagentTaskProjectionSchema).optional(),
  pendingMessage: PendingChatMessageSchema.nullable().optional(),
  seq: z.number().int().positive(),
});

export type ChatRunSnapshot = z.infer<typeof ChatRunSnapshotSchema>;

/**
 * - `replay`: the events the caller was missing follow right after this
 *   response, each on its own event frame; `runId` + `toSeq` name the last
 *   one sent, which is the caller's new cursor. The live stream continues
 *   while `active`.
 * - `resume`: nothing is resent; `run` is the run's whole state as of
 *   `run.seq`, which becomes the caller's new cursor.
 * - `snapshot`: nothing can be streamed from memory; drop any local run state
 *   and realign with `chat.messages.list`.
 */
export const ChatSubscribeResultSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('replay'),
    sessionId: z.string().min(1),
    runId: z.string().min(1),
    toSeq: z.number().int().positive(),
    active: z.boolean(),
    pendingMessage: PendingChatMessageSchema.nullable().optional(),
  }),
  z.object({
    mode: z.literal('resume'),
    sessionId: z.string().min(1),
    run: ChatRunSnapshotSchema,
  }),
  z.object({
    mode: z.literal('snapshot'),
    sessionId: z.string().min(1),
    runId: z.string().nullable(),
    status: ChatRunStatusSchema.nullable(),
    pendingMessage: PendingChatMessageSchema.nullable().optional(),
  }),
]);

// Typed WS Event Payloads
export const ConnectionReadyPayloadSchema = z.object({
  user: UserDtoSchema,
  connectionId: z.string().min(1),
  executionTargetStatus: ExecutionTargetStatusSchema.optional(),
  cloudSandboxStatus: ExecutionTargetStatusSchema.optional(),
  voiceSttEnabled: z.boolean().optional(),
  routineWriteGuardEnabled: z.boolean().optional(),
  modelTierStatuses: ModelTierStatusesSchema.optional(),
});

export const ExecutionTargetUpdatedPayloadSchema = z.object({
  status: ExecutionTargetStatusSchema,
  cloudSandboxStatus: ExecutionTargetStatusSchema.optional(),
});

export const BotsCreatedPayloadSchema = z.object({
  bot: BotDtoSchema,
});

export const BotsUpdatedPayloadSchema = z.object({
  bots: z.array(BotDtoSchema),
});

export const BotsDeletedPayloadSchema = z.object({
  botId: z.string().min(1),
});

export const GroupsCreatedPayloadSchema = z.object({
  group: GroupDtoSchema,
});

export const GroupsUpdatedPayloadSchema = z.object({
  group: GroupDtoSchema,
});

export const GroupsDeletedPayloadSchema = z.object({
  groupId: z.string().min(1),
});

export const SessionRevokedPayloadSchema = z.object({
  reason: z.string(),
});

export const MachinesUpdatedPayloadSchema = z.object({
  machines: z.array(DesktopHostDtoSchema),
});

export interface WsMethodMap extends RoutinesWsMethodMap, ChannelsWsMethodMap, ListingsWsMethodMap, ArtifactStateWsMethodMap, ArtifactSharesWsMethodMap, ActivityWsMethodMap, DigestWsMethodMap, BrowserLiveWsMethodMap, SessionsWsMethodMap {
  'system.ping': {
    params: z.infer<typeof SystemPingParamsSchema>;
    result: z.infer<typeof SystemPingResultSchema>;
  };
  'bots.list': {
    params: Record<string, never>;
    result: z.infer<typeof BotsListResultSchema>;
  };
  'groups.list': {
    params: Record<string, never>;
    result: z.infer<typeof GroupsListResultSchema>;
  };
  'groups.create': {
    params: z.infer<typeof GroupsCreateParamsSchema>;
    result: z.infer<typeof GroupsCreateResultSchema>;
  };
  'groups.update': {
    params: z.infer<typeof GroupsUpdateParamsSchema>;
    result: z.infer<typeof GroupsUpdateResultSchema>;
  };
  'groups.delete': {
    params: z.infer<typeof GroupsDeleteParamsSchema>;
    result: z.infer<typeof GroupsDeleteResultSchema>;
  };
  'chat.messages.list': {
    params: z.infer<typeof ChatMessagesListParamsSchema>;
    result: z.infer<typeof ChatMessagesListResultSchema>;
  };
  'chat.send': {
    params: z.infer<typeof ChatSendParamsSchema>;
    result: z.infer<typeof ChatSendResultSchema>;
  };
  'execution.status.get': {
    params: z.infer<typeof ExecutionStatusGetParamsSchema>;
    result: z.infer<typeof ExecutionStatusGetResultSchema>;
  };
  'machines.list': {
    params: Record<string, never>;
    result: z.infer<typeof MachinesListResultSchema>;
  };
  'machines.toggleRemoteUse': {
    params: z.infer<typeof MachinesToggleRemoteUseParamsSchema>;
    result: z.infer<typeof MachinesToggleRemoteUseResultSchema>;
  };
  'machines.remove': {
    params: z.infer<typeof MachinesRemoveParamsSchema>;
    result: z.infer<typeof MachinesRemoveResultSchema>;
  };
  'connectors.list': {
    params: Record<string, never>;
    result: z.infer<typeof ConnectorsListResultSchema>;
  };
  'connectors.create': {
    params: z.infer<typeof ConnectorsCreateParamsSchema>;
    result: z.infer<typeof ConnectorsCreateResultSchema>;
  };
  'connectors.update': {
    params: z.infer<typeof ConnectorsUpdateParamsSchema>;
    result: z.infer<typeof ConnectorsUpdateResultSchema>;
  };
  'connectors.delete': {
    params: z.infer<typeof ConnectorsDeleteParamsSchema>;
    result: z.infer<typeof ConnectorsDeleteResultSchema>;
  };
  'connectors.test': {
    params: z.infer<typeof ConnectorsTestParamsSchema>;
    result: z.infer<typeof ConnectorsTestResultSchema>;
  };
  'connectors.oauth.start': {
    params: z.infer<typeof ConnectorsOAuthStartParamsSchema>;
    result: z.infer<typeof ConnectorsOAuthStartResultSchema>;
  };
  'connectors.oauth.revoke': {
    params: z.infer<typeof ConnectorsOAuthRevokeParamsSchema>;
    result: z.infer<typeof ConnectorsOAuthRevokeResultSchema>;
  };
  'bots.setConnectors': {
    params: z.infer<typeof BotsSetConnectorsParamsSchema>;
    result: z.infer<typeof BotsSetConnectorsResultSchema>;
  };
  'memories.list': {
    params: z.infer<typeof MemoriesListParamsSchema>;
    result: z.infer<typeof MemoriesListResultSchema>;
  };
  'memories.delete': {
    params: z.infer<typeof MemoriesDeleteParamsSchema>;
    result: z.infer<typeof MemoriesDeleteResultSchema>;
  };
  'memories.update': {
    params: z.infer<typeof MemoriesUpdateParamsSchema>;
    result: z.infer<typeof MemoriesUpdateResultSchema>;
  };
  'artifacts.list': {
    params: z.infer<typeof ArtifactsListParamsSchema>;
    result: z.infer<typeof ArtifactsListResultSchema>;
  };
  'artifacts.get': {
    params: z.infer<typeof ArtifactsGetParamsSchema>;
    result: z.infer<typeof ArtifactsGetResultSchema>;
  };
  'artifacts.pin': {
    params: z.infer<typeof ArtifactsPinParamsSchema>;
    result: z.infer<typeof ArtifactsPinResultSchema>;
  };
  'artifacts.delete': {
    params: z.infer<typeof ArtifactsDeleteParamsSchema>;
    result: z.infer<typeof ArtifactsDeleteResultSchema>;
  };
  'skills.list': {
    params: Record<string, never>;
    result: z.infer<typeof SkillsListResultSchema>;
  };
  'skills.delete': {
    params: z.infer<typeof SkillsDeleteParamsSchema>;
    result: z.infer<typeof SkillsDeleteResultSchema>;
  };
  'chat.stop': {
    params: z.infer<typeof ChatStopParamsSchema>;
    result: z.infer<typeof ChatStopResultSchema>;
  };
  'chat.pending.interrupt': {
    params: z.infer<typeof ChatPendingInterruptParamsSchema>;
    result: z.infer<typeof ChatPendingInterruptResultSchema>;
  };
  'chat.approval.resolve': {
    params: z.infer<typeof ChatApprovalResolveParamsSchema>;
    result: z.infer<typeof ChatApprovalResolveResultSchema>;
  };
  'chat.subscribe': {
    params: z.infer<typeof ChatSubscribeParamsSchema>;
    result: z.infer<typeof ChatSubscribeResultSchema>;
  };
}

export type WsMethodName = keyof WsMethodMap;

export interface WsEventMap extends RoutinesWsEventMap, ArtifactStateWsEventMap, ChannelsWsEventMap, ActivityWsEventMap, DigestWsEventMap {
  'connection.ready': z.infer<typeof ConnectionReadyPayloadSchema>;
  'execution.target.updated': z.infer<typeof ExecutionTargetUpdatedPayloadSchema>;
  'bots.created': z.infer<typeof BotsCreatedPayloadSchema>;
  'bots.updated': z.infer<typeof BotsUpdatedPayloadSchema>;
  'bots.deleted': z.infer<typeof BotsDeletedPayloadSchema>;
  'groups.created': z.infer<typeof GroupsCreatedPayloadSchema>;
  'groups.updated': z.infer<typeof GroupsUpdatedPayloadSchema>;
  'groups.deleted': z.infer<typeof GroupsDeletedPayloadSchema>;
  'machines.updated': z.infer<typeof MachinesUpdatedPayloadSchema>;
  'connectors.updated': z.infer<typeof ConnectorsUpdatedPayloadSchema>;
  'connectors.oauth.completed': z.infer<
    typeof ConnectorsOAuthCompletedPayloadSchema
  >;
  'connectors.setup.requested': z.infer<
    typeof ConnectorsSetupRequestedPayloadSchema
  >;
  'memories.updated': z.infer<typeof MemoriesUpdatedPayloadSchema>;
  'artifacts.updated': z.infer<typeof ArtifactsUpdatedPayloadSchema>;
  'artifacts.deleted': z.infer<typeof ArtifactsDeletedPayloadSchema>;
  'skills.updated': z.infer<typeof SkillsUpdatedPayloadSchema>;
  'session.revoked': z.infer<typeof SessionRevokedPayloadSchema>;
  'chat.run.started': z.infer<typeof ChatRunStartedPayloadSchema>;
  'chat.thinking.delta': z.infer<typeof ChatThinkingDeltaPayloadSchema>;
  'chat.progress': z.infer<typeof ChatProgressPayloadSchema>;
  'chat.subagent.updated': z.infer<typeof ChatSubagentUpdatedPayloadSchema>;
  'chat.text.delta': z.infer<typeof ChatTextDeltaPayloadSchema>;
  'chat.tool.started': z.infer<typeof ChatToolStartedPayloadSchema>;
  'chat.tool.approval.requested': z.infer<typeof ChatToolApprovalRequestedPayloadSchema>;
  'chat.tool.approval.resolved': z.infer<typeof ChatToolApprovalResolvedPayloadSchema>;
  'chat.tool.completed': z.infer<typeof ChatToolCompletedPayloadSchema>;
  'chat.relay.step': z.infer<typeof ChatRelayStepPayloadSchema>;
  'chat.run.completed': z.infer<typeof ChatRunCompletedPayloadSchema>;
  'chat.run.failed': z.infer<typeof ChatRunFailedPayloadSchema>;
  'chat.run.cancelled': z.infer<typeof ChatRunCancelledPayloadSchema>;
  'chat.pending.updated': z.infer<typeof ChatPendingUpdatedPayloadSchema>;
}

export type WsEventName = keyof WsEventMap;

export type ChatRunEventName = Exclude<
  Extract<WsEventName, `chat.${string}`>,
  'chat.pending.updated'
>;

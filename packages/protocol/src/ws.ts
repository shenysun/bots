import { z } from 'zod';
import {
  BotDtoSchema,
  DesktopHostDtoSchema,
  ExecutionApprovalCategorySchema,
  ExecutionApprovalDecisionSchema,
  ExecutionApprovalOutcomeSchema,
  ExecutionTargetStatusSchema,
  ThreadDtoSchema,
  ThreadMessageDtoSchema,
  ToolCallProjectionSchema,
  UserDtoSchema,
} from './domain.js';
import { ProtocolErrorSchema } from './errors.js';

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

export const ThreadsListParamsSchema = z.object({
  botId: z.string().min(1),
});

export const ThreadsListResultSchema = z.object({
  threads: z.array(ThreadDtoSchema),
});

export const ThreadsCreateParamsSchema = z.object({
  botId: z.string().min(1),
  title: z.string().trim().min(1).max(200).optional(),
});

export const ThreadsCreateResultSchema = z.object({
  thread: ThreadDtoSchema,
});

export const ThreadsDeleteParamsSchema = z.object({
  threadId: z.string().min(1),
});

export const ThreadsDeleteResultSchema = z.object({
  deleted: z.literal(true),
  threadId: z.string().min(1),
  botId: z.string().min(1),
});

export const ThreadsMessagesListParamsSchema = z.object({
  threadId: z.string().min(1),
});

export const ThreadsMessagesListResultSchema = z.object({
  threadId: z.string().min(1),
  messages: z.array(ThreadMessageDtoSchema),
});

/**
 * `clientMessageId` makes a send idempotent: resending the same id on the
 * same Thread returns the original run instead of starting (or rejecting)
 * another.
 */
export const ChatSendParamsSchema = z.object({
  threadId: z.string().min(1),
  content: z.string().trim().min(1).max(32_000),
  clientMessageId: z.string().trim().min(1).max(128).optional(),
});

export const ChatSendResultSchema = z.object({
  runId: z.string().min(1),
  threadId: z.string().min(1),
  deduplicated: z.boolean().optional(),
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

/** Stops the active run of a Thread; `runId` pins the stop to one run. */
export const ChatStopParamsSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1).optional(),
});

/**
 * `stopped: false` with `runId: null` is the idempotent answer when nothing
 * is left to stop.
 */
export const ChatStopResultSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().nullable(),
  stopped: z.boolean(),
});

export const ChatApprovalResolveParamsSchema = z.object({
  threadId: z.string().trim().min(1).max(128),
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
 * Attaches a connection to a Thread's run stream. The cursor (`runId` +
 * `afterSeq`) names the last event the caller has already applied. Run-scoped
 * events carry a per-run `seq` on the event frame that increases by one from
 * the first event of the run.
 */
export const ThreadsSubscribeParamsSchema = z.object({
  threadId: z.string().min(1),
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
  userMessage: ThreadMessageDtoSchema,
  status: z.enum(['thinking', 'streaming']),
  thinking: z.string(),
  content: z.string(),
  toolCalls: z.array(ToolCallProjectionSchema),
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
 *   and realign with `threads.messages.list`.
 */
export const ThreadsSubscribeResultSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('replay'),
    threadId: z.string().min(1),
    runId: z.string().min(1),
    toSeq: z.number().int().positive(),
    active: z.boolean(),
  }),
  z.object({
    mode: z.literal('resume'),
    threadId: z.string().min(1),
    run: ChatRunSnapshotSchema,
  }),
  z.object({
    mode: z.literal('snapshot'),
    threadId: z.string().min(1),
    runId: z.string().nullable(),
    status: ChatRunStatusSchema.nullable(),
  }),
]);

// Typed WS Event Payloads
export const ConnectionReadyPayloadSchema = z.object({
  user: UserDtoSchema,
  connectionId: z.string().min(1),
  executionTargetStatus: ExecutionTargetStatusSchema.optional(),
  cloudSandboxStatus: ExecutionTargetStatusSchema.optional(),
});

export const ExecutionTargetUpdatedPayloadSchema = z.object({
  status: ExecutionTargetStatusSchema,
  cloudSandboxStatus: ExecutionTargetStatusSchema.optional(),
});

export const BotsCreatedPayloadSchema = z.object({
  bot: BotDtoSchema,
  initialThread: ThreadDtoSchema,
});

export const BotsUpdatedPayloadSchema = z.object({
  bots: z.array(BotDtoSchema),
});

export const BotsDeletedPayloadSchema = z.object({
  botId: z.string().min(1),
});

export const ThreadsUpdatedPayloadSchema = z.object({
  botId: z.string().min(1),
  threads: z.array(ThreadDtoSchema),
});

export const SessionRevokedPayloadSchema = z.object({
  reason: z.string(),
});

export const MachinesUpdatedPayloadSchema = z.object({
  machines: z.array(DesktopHostDtoSchema),
});

export const ChatRunStartedPayloadSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  botId: z.string().min(1),
  userMessage: ThreadMessageDtoSchema,
});

export const ChatThinkingDeltaPayloadSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  delta: z.string(),
});

export const ChatTextDeltaPayloadSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  delta: z.string(),
});

export const ChatToolStartedPayloadSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  name: z.string().min(1),
  summary: z.string(),
  input: z.unknown().optional(),
});

export const ChatToolCompletedPayloadSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  name: z.string().min(1),
  summary: z.string(),
  output: z.unknown().optional(),
  isError: z.boolean().optional(),
});

export const ChatToolApprovalRequestedPayloadSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  approvalId: z.string().min(1),
  category: ExecutionApprovalCategorySchema,
  machineId: z.string().min(1),
  machineLabel: z.string().min(1),
  toolName: z.string().min(1),
  summary: z.string(),
  input: z.unknown().optional(),
  expiresAt: z.string(),
});

export const ChatToolApprovalResolvedPayloadSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  approvalId: z.string().min(1),
  outcome: ExecutionApprovalOutcomeSchema,
});

export const ChatRunCompletedPayloadSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  message: ThreadMessageDtoSchema,
});

export const ChatRunFailedPayloadSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  error: ProtocolErrorSchema,
});

/**
 * Terminal event of a stopped run; `message` holds everything generated
 * before the stop.
 */
export const ChatRunCancelledPayloadSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  message: ThreadMessageDtoSchema,
});

export interface WsMethodMap {
  'system.ping': {
    params: z.infer<typeof SystemPingParamsSchema>;
    result: z.infer<typeof SystemPingResultSchema>;
  };
  'bots.list': {
    params: Record<string, never>;
    result: z.infer<typeof BotsListResultSchema>;
  };
  'threads.list': {
    params: z.infer<typeof ThreadsListParamsSchema>;
    result: z.infer<typeof ThreadsListResultSchema>;
  };
  'threads.create': {
    params: z.infer<typeof ThreadsCreateParamsSchema>;
    result: z.infer<typeof ThreadsCreateResultSchema>;
  };
  'threads.delete': {
    params: z.infer<typeof ThreadsDeleteParamsSchema>;
    result: z.infer<typeof ThreadsDeleteResultSchema>;
  };
  'threads.messages.list': {
    params: z.infer<typeof ThreadsMessagesListParamsSchema>;
    result: z.infer<typeof ThreadsMessagesListResultSchema>;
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
  'chat.stop': {
    params: z.infer<typeof ChatStopParamsSchema>;
    result: z.infer<typeof ChatStopResultSchema>;
  };
  'chat.approval.resolve': {
    params: z.infer<typeof ChatApprovalResolveParamsSchema>;
    result: z.infer<typeof ChatApprovalResolveResultSchema>;
  };
  'threads.subscribe': {
    params: z.infer<typeof ThreadsSubscribeParamsSchema>;
    result: z.infer<typeof ThreadsSubscribeResultSchema>;
  };
}

export type WsMethodName = keyof WsMethodMap;

export interface WsEventMap {
  'connection.ready': z.infer<typeof ConnectionReadyPayloadSchema>;
  'execution.target.updated': z.infer<typeof ExecutionTargetUpdatedPayloadSchema>;
  'bots.created': z.infer<typeof BotsCreatedPayloadSchema>;
  'bots.updated': z.infer<typeof BotsUpdatedPayloadSchema>;
  'bots.deleted': z.infer<typeof BotsDeletedPayloadSchema>;
  'threads.updated': z.infer<typeof ThreadsUpdatedPayloadSchema>;
  'machines.updated': z.infer<typeof MachinesUpdatedPayloadSchema>;
  'session.revoked': z.infer<typeof SessionRevokedPayloadSchema>;
  'chat.run.started': z.infer<typeof ChatRunStartedPayloadSchema>;
  'chat.thinking.delta': z.infer<typeof ChatThinkingDeltaPayloadSchema>;
  'chat.text.delta': z.infer<typeof ChatTextDeltaPayloadSchema>;
  'chat.tool.started': z.infer<typeof ChatToolStartedPayloadSchema>;
  'chat.tool.approval.requested': z.infer<typeof ChatToolApprovalRequestedPayloadSchema>;
  'chat.tool.approval.resolved': z.infer<typeof ChatToolApprovalResolvedPayloadSchema>;
  'chat.tool.completed': z.infer<typeof ChatToolCompletedPayloadSchema>;
  'chat.run.completed': z.infer<typeof ChatRunCompletedPayloadSchema>;
  'chat.run.cancelled': z.infer<typeof ChatRunCancelledPayloadSchema>;
  'chat.run.failed': z.infer<typeof ChatRunFailedPayloadSchema>;
}

export type WsEventName = keyof WsEventMap;

/** Every event scoped to one chat run: the frames that carry a `seq`. */
export const CHAT_RUN_EVENT_NAMES = [
  'chat.run.started',
  'chat.thinking.delta',
  'chat.text.delta',
  'chat.tool.started',
  'chat.tool.approval.requested',
  'chat.tool.approval.resolved',
  'chat.tool.completed',
  'chat.run.completed',
  'chat.run.cancelled',
  'chat.run.failed',
] as const satisfies readonly WsEventName[];

export type ChatRunEventName = (typeof CHAT_RUN_EVENT_NAMES)[number];

import { z } from 'zod';
import {
  BotDtoSchema,
  ExecutionTargetStatusSchema,
  ThreadDtoSchema,
  ThreadMessageDtoSchema,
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

export const ChatSendParamsSchema = z.object({
  threadId: z.string().min(1),
  content: z.string().trim().min(1).max(32_000),
});

export const ChatSendResultSchema = z.object({
  runId: z.string().min(1),
  threadId: z.string().min(1),
});

export const ExecutionStatusGetParamsSchema = z.object({}).optional();

export const ExecutionStatusGetResultSchema = z.object({
  status: ExecutionTargetStatusSchema,
});

// Typed WS Event Payloads
export const ConnectionReadyPayloadSchema = z.object({
  user: UserDtoSchema,
  connectionId: z.string().min(1),
  executionTargetStatus: ExecutionTargetStatusSchema.optional(),
});

export const ExecutionTargetUpdatedPayloadSchema = z.object({
  status: ExecutionTargetStatusSchema,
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
    params: Record<string, never>;
    result: z.infer<typeof ExecutionStatusGetResultSchema>;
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
  'session.revoked': z.infer<typeof SessionRevokedPayloadSchema>;
  'chat.run.started': z.infer<typeof ChatRunStartedPayloadSchema>;
  'chat.thinking.delta': z.infer<typeof ChatThinkingDeltaPayloadSchema>;
  'chat.text.delta': z.infer<typeof ChatTextDeltaPayloadSchema>;
  'chat.tool.started': z.infer<typeof ChatToolStartedPayloadSchema>;
  'chat.tool.completed': z.infer<typeof ChatToolCompletedPayloadSchema>;
  'chat.run.completed': z.infer<typeof ChatRunCompletedPayloadSchema>;
  'chat.run.failed': z.infer<typeof ChatRunFailedPayloadSchema>;
}

export type WsEventName = keyof WsEventMap;

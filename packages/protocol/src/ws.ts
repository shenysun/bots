import { z } from 'zod';
import { BotDtoSchema, ThreadDtoSchema, UserDtoSchema } from './domain.js';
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

// Typed WS Event Payloads
export const ConnectionReadyPayloadSchema = z.object({
  user: UserDtoSchema,
  connectionId: z.string().min(1),
});

export const BotsUpdatedPayloadSchema = z.object({
  bots: z.array(BotDtoSchema),
});

export const ThreadsUpdatedPayloadSchema = z.object({
  botId: z.string().min(1),
  threads: z.array(ThreadDtoSchema),
});

export const SessionRevokedPayloadSchema = z.object({
  reason: z.string(),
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
}

export type WsMethodName = keyof WsMethodMap;

export interface WsEventMap {
  'connection.ready': z.infer<typeof ConnectionReadyPayloadSchema>;
  'bots.updated': z.infer<typeof BotsUpdatedPayloadSchema>;
  'threads.updated': z.infer<typeof ThreadsUpdatedPayloadSchema>;
  'session.revoked': z.infer<typeof SessionRevokedPayloadSchema>;
}

export type WsEventName = keyof WsEventMap;

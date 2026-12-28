import { z } from 'zod';

export const CHANNEL_PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
export const CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER = 5;

export const ChannelProviderSchema = z.enum(['telegram']);
export type ChannelProvider = z.infer<typeof ChannelProviderSchema>;

export const ChannelStatusSchema = z.enum([
  'disconnected',
  'connecting',
  'connected',
  'error',
]);
export type ChannelStatus = z.infer<typeof ChannelStatusSchema>;

export const ChannelExternalChatTypeSchema = z.enum(['dm', 'group']);
export type ChannelExternalChatType = z.infer<
  typeof ChannelExternalChatTypeSchema
>;

export const ChannelTargetTypeSchema = z.enum(['bot', 'group']);
export type ChannelTargetType = z.infer<typeof ChannelTargetTypeSchema>;

export const ChannelBindingDtoSchema = z.object({
  id: z.string().min(1),
  channelId: z.string().min(1),
  userId: z.string().min(1),
  externalChatId: z.string().min(1),
  externalChatType: ChannelExternalChatTypeSchema,
  externalChatTitle: z.string().nullable(),
  ownerExternalUserId: z.string().min(1),
  targetType: ChannelTargetTypeSchema,
  targetId: z.string().min(1),
  notifyProactive: z.boolean(),
  inboundOnly: z.boolean().default(false),
  preferredMachineId: z.string().trim().min(1).max(64).nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ChannelBindingDto = z.infer<typeof ChannelBindingDtoSchema>;

/**
 * Public DTO for an External Channel. Never includes raw bot tokens,
 * encrypted credential payloads, or internal polling cursors.
 */
export const ExternalChannelDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  provider: ChannelProviderSchema,
  name: z.string().min(1).max(100),
  credentialHint: z.string().min(1).max(64),
  enabled: z.boolean(),
  status: ChannelStatusSchema,
  lastError: z.string().nullable(),
  bindings: z.array(ChannelBindingDtoSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ExternalChannelDto = z.infer<typeof ExternalChannelDtoSchema>;

export const ChannelPairingCodeDtoSchema = z.object({
  code: z.string().min(1).max(32),
  channelId: z.string().min(1),
  targetType: ChannelTargetTypeSchema,
  targetId: z.string().min(1),
  notifyProactive: z.boolean(),
  inboundOnly: z.boolean().default(false),
  expiresAt: z.string(),
});
export type ChannelPairingCodeDto = z.infer<typeof ChannelPairingCodeDtoSchema>;

// WS RPC Params & Results
export const ChannelsListParamsSchema = z.object({}).optional();
export const ChannelsListResultSchema = z.object({
  channels: z.array(ExternalChannelDtoSchema),
});

export const ChannelsCreateParamsSchema = z.object({
  provider: ChannelProviderSchema,
  name: z.string().trim().min(1).max(100),
  botToken: z.string().trim().min(1).max(512),
  enabled: z.boolean().optional(),
});
export const ChannelsCreateResultSchema = z.object({
  channel: ExternalChannelDtoSchema,
});

export const ChannelsUpdateParamsSchema = z.object({
  channelId: z.string().trim().min(1),
  name: z.string().trim().min(1).max(100).optional(),
  botToken: z.string().trim().min(1).max(512).optional(),
  enabled: z.boolean().optional(),
});
export const ChannelsUpdateResultSchema = z.object({
  channel: ExternalChannelDtoSchema,
});

export const ChannelsDeleteParamsSchema = z.object({
  channelId: z.string().trim().min(1),
});
export const ChannelsDeleteResultSchema = z.object({
  deleted: z.literal(true),
  channelId: z.string().min(1),
});

export const ChannelsTestParamsSchema = z
  .object({
    channelId: z.string().trim().min(1).optional(),
    provider: ChannelProviderSchema.optional(),
    botToken: z.string().trim().min(1).max(512).optional(),
  })
  .refine(
    (val) => val.channelId !== undefined || val.botToken !== undefined,
    { message: 'Either channelId or botToken is required' },
  );
export const ChannelsTestResultSchema = z.object({
  ok: z.boolean(),
  botUsername: z.string().optional(),
  botDisplayName: z.string().optional(),
  error: z.string().optional(),
});

export const ChannelsPairingCreateParamsSchema = z.object({
  channelId: z.string().trim().min(1),
  targetType: ChannelTargetTypeSchema,
  targetId: z.string().trim().min(1),
  notifyProactive: z.boolean().optional(),
  inboundOnly: z.boolean().optional(),
});
export const ChannelsPairingCreateResultSchema = z.object({
  pairing: ChannelPairingCodeDtoSchema,
});

export const ChannelsBindingsUpdateParamsSchema = z
  .object({
    bindingId: z.string().trim().min(1),
    notifyProactive: z.boolean().optional(),
    inboundOnly: z.boolean().optional(),
    preferredMachineId: z.string().trim().min(1).max(64).nullable().optional(),
  })
  .refine(
    (val) =>
      val.notifyProactive !== undefined ||
      val.inboundOnly !== undefined ||
      val.preferredMachineId !== undefined,
    { message: 'At least one binding field must be provided' },
  );
export const ChannelsBindingsUpdateResultSchema = z.object({
  binding: ChannelBindingDtoSchema,
});

export const ChannelsBindingsDeleteParamsSchema = z.object({
  bindingId: z.string().trim().min(1),
});
export const ChannelsBindingsDeleteResultSchema = z.object({
  deleted: z.literal(true),
  bindingId: z.string().min(1),
});

// WS Event Payloads
export const ChannelsUpdatedPayloadSchema = z.object({
  channels: z.array(ExternalChannelDtoSchema),
});

export interface ChannelsWsMethodMap {
  'channels.list': {
    params: Record<string, never>;
    result: z.infer<typeof ChannelsListResultSchema>;
  };
  'channels.create': {
    params: z.infer<typeof ChannelsCreateParamsSchema>;
    result: z.infer<typeof ChannelsCreateResultSchema>;
  };
  'channels.update': {
    params: z.infer<typeof ChannelsUpdateParamsSchema>;
    result: z.infer<typeof ChannelsUpdateResultSchema>;
  };
  'channels.delete': {
    params: z.infer<typeof ChannelsDeleteParamsSchema>;
    result: z.infer<typeof ChannelsDeleteResultSchema>;
  };
  'channels.test': {
    params: z.infer<typeof ChannelsTestParamsSchema>;
    result: z.infer<typeof ChannelsTestResultSchema>;
  };
  'channels.pairing.create': {
    params: z.infer<typeof ChannelsPairingCreateParamsSchema>;
    result: z.infer<typeof ChannelsPairingCreateResultSchema>;
  };
  'channels.bindings.update': {
    params: z.infer<typeof ChannelsBindingsUpdateParamsSchema>;
    result: z.infer<typeof ChannelsBindingsUpdateResultSchema>;
  };
  'channels.bindings.delete': {
    params: z.infer<typeof ChannelsBindingsDeleteParamsSchema>;
    result: z.infer<typeof ChannelsBindingsDeleteResultSchema>;
  };
}

export interface ChannelsWsEventMap {
  'channels.updated': z.infer<typeof ChannelsUpdatedPayloadSchema>;
}

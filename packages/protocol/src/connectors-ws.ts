import { z } from 'zod';
import {
  BotDtoSchema,
  McpConnectorApprovalModeSchema,
  McpConnectorDtoSchema,
  McpConnectorTransportSchema,
} from './domain.js';

export const McpConnectorHeadersInputSchema = z.record(
  z.string().trim().min(1).max(128),
  z.string().max(4096),
);

export const ConnectorsListParamsSchema = z.object({}).optional();

export const ConnectorsListResultSchema = z.object({
  connectors: z.array(McpConnectorDtoSchema),
});

export const ConnectorsCreateParamsSchema = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9_-]*$/, 'slug must be lowercase alphanumeric with - or _')
    .optional(),
  transport: McpConnectorTransportSchema,
  url: z.string().trim().min(1).max(2048),
  headers: McpConnectorHeadersInputSchema.optional(),
  approvalMode: McpConnectorApprovalModeSchema.optional(),
  enabled: z.boolean().optional(),
  mountBotId: z.string().trim().min(1).optional(),
});

export const ConnectorsCreateResultSchema = z.object({
  connector: McpConnectorDtoSchema,
});

export const ConnectorsUpdateParamsSchema = z.object({
  connectorId: z.string().trim().min(1),
  name: z.string().trim().min(1).max(100).optional(),
  transport: McpConnectorTransportSchema.optional(),
  url: z.string().trim().min(1).max(2048).optional(),
  headers: McpConnectorHeadersInputSchema.optional(),
  approvalMode: McpConnectorApprovalModeSchema.optional(),
  enabled: z.boolean().optional(),
  mountBotId: z.string().trim().min(1).optional(),
});

export const ConnectorsUpdateResultSchema = z.object({
  connector: McpConnectorDtoSchema,
});

export const ConnectorsDeleteParamsSchema = z.object({
  connectorId: z.string().trim().min(1),
});

export const ConnectorsDeleteResultSchema = z.object({
  deleted: z.literal(true),
  connectorId: z.string().min(1),
});

export const ConnectorsTestParamsSchema = z.union([
  z.object({
    connectorId: z.string().trim().min(1),
  }),
  z.object({
    transport: McpConnectorTransportSchema,
    url: z.string().trim().min(1).max(2048),
    headers: McpConnectorHeadersInputSchema.optional(),
  }),
]);

export const McpDiscoveredToolSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
});

export type McpDiscoveredTool = z.infer<typeof McpDiscoveredToolSchema>;

export const ConnectorsTestResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  tools: z.array(McpDiscoveredToolSchema),
  error: z.string().optional(),
});

export type ConnectorsTestResult = z.infer<typeof ConnectorsTestResultSchema>;

export const BotsSetConnectorsParamsSchema = z.object({
  botId: z.string().trim().min(1),
  connectorIds: z.array(z.string().trim().min(1)).max(50),
});

export const BotsSetConnectorsResultSchema = z.object({
  bot: BotDtoSchema,
});

export const ConnectorsUpdatedPayloadSchema = z.object({
  connectors: z.array(McpConnectorDtoSchema),
});

export const ConnectorsSetupRequestedPayloadSchema = z.object({
  requestId: z.string().min(1),
  botId: z.string().min(1),
  templateId: z.string().min(1).optional(),
  name: z.string().min(1).max(100).optional(),
  slug: z.string().min(1).max(64).optional(),
  transport: McpConnectorTransportSchema.optional(),
  url: z.string().min(1).max(2048).optional(),
  requiresAuth: z.boolean(),
  reason: z.string().max(300).optional(),
});

export type ConnectorsSetupRequestedPayload = z.infer<
  typeof ConnectorsSetupRequestedPayloadSchema
>;

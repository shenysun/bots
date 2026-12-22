import { z } from 'zod';

export const SELF_CONFIG_MCP_SERVER_NAME = 'self_config';

export const SELF_CONFIG_CREATE_BOT_TOOL_NAME = 'create_bot';
export const SELF_CONFIG_CREATE_GROUP_TOOL_NAME = 'create_group';

export const SELF_CONFIG_CREATE_BOT_MCP_TOOL = `mcp__${SELF_CONFIG_MCP_SERVER_NAME}__${SELF_CONFIG_CREATE_BOT_TOOL_NAME}`;
export const SELF_CONFIG_CREATE_GROUP_MCP_TOOL = `mcp__${SELF_CONFIG_MCP_SERVER_NAME}__${SELF_CONFIG_CREATE_GROUP_TOOL_NAME}`;

export const SelfConfigToolResultEnvelopeSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string().optional(),
  data: z.unknown().optional(),
});

export const SelfConfigCreateBotResultDataSchema = z.object({
  bot: z.object({
    id: z.string().min(1),
  }),
});

export const SelfConfigCreateGroupResultDataSchema = z.object({
  group: z.object({
    id: z.string().min(1),
  }),
});

export type SelfConfigCreatedEntity =
  | { readonly kind: 'bot'; readonly id: string }
  | { readonly kind: 'group'; readonly id: string };

function decodeToolOutput(output: unknown): unknown {
  if (typeof output === 'string') {
    try {
      return JSON.parse(output);
    } catch {
      return null;
    }
  }
  return output;
}

export function parseSelfConfigCreatedEntity(
  toolName: string,
  output: unknown,
): SelfConfigCreatedEntity | null {
  const isCreateBot =
    toolName === SELF_CONFIG_CREATE_BOT_TOOL_NAME ||
    toolName === SELF_CONFIG_CREATE_BOT_MCP_TOOL;
  const isCreateGroup =
    toolName === SELF_CONFIG_CREATE_GROUP_TOOL_NAME ||
    toolName === SELF_CONFIG_CREATE_GROUP_MCP_TOOL;
  if (!isCreateBot && !isCreateGroup) {
    return null;
  }

  const envelope = SelfConfigToolResultEnvelopeSchema.safeParse(
    decodeToolOutput(output),
  );
  if (!envelope.success || !envelope.data.ok) {
    return null;
  }

  if (isCreateBot) {
    const parsed = SelfConfigCreateBotResultDataSchema.safeParse(
      envelope.data.data,
    );
    return parsed.success ? { kind: 'bot', id: parsed.data.bot.id } : null;
  }

  const parsed = SelfConfigCreateGroupResultDataSchema.safeParse(
    envelope.data.data,
  );
  return parsed.success ? { kind: 'group', id: parsed.data.group.id } : null;
}

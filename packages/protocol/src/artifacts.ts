import { z } from 'zod';

export const ARTIFACT_MAX_CONTENT_BYTES = 256 * 1024;
export const ARTIFACT_MAX_REVISIONS = 50;

export const ARTIFACT_MCP_SERVER_NAME = 'artifacts';
export const ARTIFACT_CREATE_TOOL_NAME = 'artifact_create';
export const ARTIFACT_UPDATE_TOOL_NAME = 'artifact_update';
export const ARTIFACT_GET_TOOL_NAME = 'artifact_get';
export const ARTIFACT_LIST_TOOL_NAME = 'artifact_list';
export const ARTIFACT_PIN_TOOL_NAME = 'artifact_pin';

export const ARTIFACT_CREATE_MCP_TOOL = `mcp__${ARTIFACT_MCP_SERVER_NAME}__${ARTIFACT_CREATE_TOOL_NAME}`;
export const ARTIFACT_UPDATE_MCP_TOOL = `mcp__${ARTIFACT_MCP_SERVER_NAME}__${ARTIFACT_UPDATE_TOOL_NAME}`;
export const ARTIFACT_GET_MCP_TOOL = `mcp__${ARTIFACT_MCP_SERVER_NAME}__${ARTIFACT_GET_TOOL_NAME}`;
export const ARTIFACT_LIST_MCP_TOOL = `mcp__${ARTIFACT_MCP_SERVER_NAME}__${ARTIFACT_LIST_TOOL_NAME}`;
export const ARTIFACT_PIN_MCP_TOOL = `mcp__${ARTIFACT_MCP_SERVER_NAME}__${ARTIFACT_PIN_TOOL_NAME}`;

const utf8Encoder = new TextEncoder();

export function getArtifactContentByteLength(content: string): number {
  return utf8Encoder.encode(content).byteLength;
}

export const ArtifactKindSchema = z.enum(['html', 'markdown', 'svg', 'mermaid']);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const ArtifactContentSchema = z
  .string()
  .min(1)
  .refine(
    (value) => getArtifactContentByteLength(value) <= ARTIFACT_MAX_CONTENT_BYTES,
    {
      message: `Artifact content exceeds ${ARTIFACT_MAX_CONTENT_BYTES} bytes UTF-8 limit`,
    },
  );

export const ArtifactSummaryDtoSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(200),
  kind: ArtifactKindSchema,
  currentVersion: z.number().int().positive(),
  pinned: z.boolean(),
  summary: z.string().nullable(),
  sourceSessionId: z.string().min(1).nullable(),
  creatorBotId: z.string().min(1),
  lastAuthorBotId: z.string().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type ArtifactSummaryDto = z.infer<typeof ArtifactSummaryDtoSchema>;

export const ArtifactRevisionDtoSchema = z.object({
  artifactId: z.string().min(1),
  version: z.number().int().positive(),
  content: ArtifactContentSchema,
  summary: z.string().nullable(),
  authorBotId: z.string().min(1),
  createdAt: z.string(),
});

export type ArtifactRevisionDto = z.infer<typeof ArtifactRevisionDtoSchema>;

export const ArtifactsListParamsSchema = z.object({
  pinnedOnly: z.boolean().optional(),
});

export const ArtifactsListResultSchema = z.object({
  artifacts: z.array(ArtifactSummaryDtoSchema),
});

export const ArtifactsGetParamsSchema = z.object({
  artifactId: z.string().min(1).max(128),
  version: z.number().int().positive().optional(),
});

export const ArtifactsGetResultSchema = z.object({
  artifact: ArtifactSummaryDtoSchema,
  revision: ArtifactRevisionDtoSchema,
  availableVersions: z.array(z.number().int().positive()),
});

export type ArtifactDetailDto = z.infer<typeof ArtifactsGetResultSchema>;

export const ArtifactsPinParamsSchema = z.object({
  artifactId: z.string().min(1).max(128),
  pinned: z.boolean(),
});

export const ArtifactsPinResultSchema = z.object({
  artifact: ArtifactSummaryDtoSchema,
});

export const ArtifactsDeleteParamsSchema = z.object({
  artifactId: z.string().min(1).max(128),
});

export const ArtifactsDeleteResultSchema = z.object({
  deleted: z.literal(true),
  artifactId: z.string().min(1),
});

export const ArtifactsUpdatedPayloadSchema = z.object({
  artifact: ArtifactSummaryDtoSchema,
  sourceSessionId: z.string().min(1).nullable().optional(),
  runId: z.string().min(1).nullable().optional(),
});

export type ArtifactsUpdatedPayload = z.infer<
  typeof ArtifactsUpdatedPayloadSchema
>;

export const ArtifactsDeletedPayloadSchema = z.object({
  artifactId: z.string().min(1),
});

export type ArtifactsDeletedPayload = z.infer<
  typeof ArtifactsDeletedPayloadSchema
>;

export const ArtifactToolResultEnvelopeSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string().optional(),
  data: z.unknown().optional(),
});

export const ArtifactToolCardRefSchema = z.object({
  artifactId: z.string().min(1),
  title: z.string().min(1),
  kind: ArtifactKindSchema,
  version: z.number().int().positive(),
  pinned: z.boolean(),
});

export type ArtifactToolCardRef = z.infer<typeof ArtifactToolCardRefSchema>;

function decodeArtifactToolOutput(output: unknown): unknown {
  if (typeof output === 'string') {
    try {
      return JSON.parse(output);
    } catch {
      return null;
    }
  }
  return output;
}

export function parseArtifactToolResult(
  toolName: string,
  output: unknown,
): ArtifactToolCardRef | null {
  const isArtifactWrite =
    toolName === ARTIFACT_CREATE_TOOL_NAME ||
    toolName === ARTIFACT_CREATE_MCP_TOOL ||
    toolName === ARTIFACT_UPDATE_TOOL_NAME ||
    toolName === ARTIFACT_UPDATE_MCP_TOOL;
  if (!isArtifactWrite) {
    return null;
  }

  const envelope = ArtifactToolResultEnvelopeSchema.safeParse(
    decodeArtifactToolOutput(output),
  );
  if (!envelope.success || !envelope.data.ok) {
    return null;
  }

  const parsed = ArtifactToolCardRefSchema.safeParse(envelope.data.data);
  return parsed.success ? parsed.data : null;
}

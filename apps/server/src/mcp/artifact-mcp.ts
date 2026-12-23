import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from '@anthropic-ai/claude-agent-sdk';
import {
  ARTIFACT_CREATE_TOOL_NAME,
  ARTIFACT_GET_TOOL_NAME,
  ARTIFACT_LIST_TOOL_NAME,
  ARTIFACT_MCP_SERVER_NAME,
  ARTIFACT_PIN_TOOL_NAME,
  ARTIFACT_UPDATE_TOOL_NAME,
  ArtifactKindSchema,
  ArtifactToolResultEnvelopeSchema,
  type ArtifactSummaryDto,
  type ArtifactToolCardRef,
  type ErrorCode,
} from '@bots/protocol';
import { z } from 'zod';
import {
  ArtifactContentTooLargeError,
  assertArtifactContentWithinLimit,
  type BotsRepository,
} from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';

export { ARTIFACT_MCP_SERVER_NAME };

export const ARTIFACT_TOOL_NAMES = [
  ARTIFACT_CREATE_TOOL_NAME,
  ARTIFACT_UPDATE_TOOL_NAME,
  ARTIFACT_GET_TOOL_NAME,
  ARTIFACT_LIST_TOOL_NAME,
  ARTIFACT_PIN_TOOL_NAME,
] as const;

export type ArtifactToolName = (typeof ARTIFACT_TOOL_NAMES)[number];

export const ARTIFACT_ALLOWED_MCP_TOOLS = ARTIFACT_TOOL_NAMES.map(
  (name) => `mcp__${ARTIFACT_MCP_SERVER_NAME}__${name}`,
);

export const ArtifactCreateShape = {
  title: z.string().trim().min(1).max(200),
  kind: z.string().trim().min(1),
  content: z.string().min(1),
  summary: z.string().trim().max(500).optional(),
  pin: z.boolean().optional(),
};

export const ArtifactUpdateShape = {
  artifactId: z.string().trim().min(1).max(128),
  content: z.string().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  summary: z.string().trim().max(500).optional(),
};

export const ArtifactGetShape = {
  artifactId: z.string().trim().min(1).max(128),
  version: z.number().int().positive().optional(),
};

export const ArtifactListShape = {
  pinnedOnly: z.boolean().optional(),
  limit: z.number().int().positive().max(200).optional(),
};

export const ArtifactPinShape = {
  artifactId: z.string().trim().min(1).max(128),
  pinned: z.boolean(),
};

export interface ArtifactToolContext {
  userId: string;
  authorBotId: string;
  sourceSessionId: string;
  runId?: string;
  repository: BotsRepository;
  registry: WsConnectionRegistry;
}

export interface ArtifactToolResult
  extends z.infer<typeof ArtifactToolResultEnvelopeSchema> {
  code?: ErrorCode;
}

export interface ArtifactToolDispatcher {
  invoke(toolName: ArtifactToolName, rawInput: unknown): Promise<ArtifactToolResult>;
}

function toMcpResult(result: ArtifactToolResult) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
    isError: !result.ok,
  };
}

function fail(code: ErrorCode, message: string): ArtifactToolResult {
  return { ok: false, code, message };
}

function validateContentWithinLimit(
  content: string,
): ArtifactToolResult | null {
  try {
    assertArtifactContentWithinLimit(content);
    return null;
  } catch (err) {
    if (err instanceof ArtifactContentTooLargeError) {
      return fail('ARTIFACT_CONTENT_TOO_LARGE', err.message);
    }
    throw err;
  }
}

function buildArtifactCardResult(
  artifact: ArtifactSummaryDto,
): ArtifactToolResult {
  const card: ArtifactToolCardRef = {
    artifactId: artifact.id,
    title: artifact.title,
    kind: artifact.kind,
    version: artifact.currentVersion,
    pinned: artifact.pinned,
  };
  return {
    ok: true,
    data: {
      ...card,
      artifact,
    },
  };
}

function broadcastArtifactUpdated(
  ctx: ArtifactToolContext,
  artifact: ArtifactSummaryDto,
  includeRunContext = true,
): void {
  ctx.registry.broadcastToUser(ctx.userId, 'artifacts.updated', {
    artifact,
    ...(includeRunContext
      ? {
          sourceSessionId: ctx.sourceSessionId,
          ...(ctx.runId ? { runId: ctx.runId } : {}),
        }
      : {}),
  });
}

async function handleCreate(
  ctx: ArtifactToolContext,
  rawInput: unknown,
): Promise<ArtifactToolResult> {
  const parsed = z.object(ArtifactCreateShape).safeParse(rawInput ?? {});
  if (!parsed.success) {
    return fail('VALIDATION_ERROR', parsed.error.message);
  }
  const kindParsed = ArtifactKindSchema.safeParse(parsed.data.kind);
  if (!kindParsed.success) {
    return fail(
      'ARTIFACT_INVALID_KIND',
      `Unsupported artifact kind: ${parsed.data.kind}. Must be html, markdown, svg, or mermaid.`,
    );
  }
  const sizeError = validateContentWithinLimit(parsed.data.content);
  if (sizeError) {
    return sizeError;
  }

  const detail = await ctx.repository.createArtifact({
    userId: ctx.userId,
    title: parsed.data.title,
    kind: kindParsed.data,
    content: parsed.data.content,
    summary: parsed.data.summary ?? null,
    pinned: parsed.data.pin ?? false,
    sourceSessionId: ctx.sourceSessionId,
    authorBotId: ctx.authorBotId,
  });

  // State-before-Broadcast: emit metadata-only event after persistence settles
  broadcastArtifactUpdated(ctx, detail.artifact);

  return buildArtifactCardResult(detail.artifact);
}

async function handleUpdate(
  ctx: ArtifactToolContext,
  rawInput: unknown,
): Promise<ArtifactToolResult> {
  const parsed = z.object(ArtifactUpdateShape).safeParse(rawInput ?? {});
  if (!parsed.success) {
    return fail('VALIDATION_ERROR', parsed.error.message);
  }
  const sizeError = validateContentWithinLimit(parsed.data.content);
  if (sizeError) {
    return sizeError;
  }

  const detail = await ctx.repository.updateArtifact({
    userId: ctx.userId,
    artifactId: parsed.data.artifactId,
    content: parsed.data.content,
    title: parsed.data.title,
    summary: parsed.data.summary,
    authorBotId: ctx.authorBotId,
  });
  if (!detail) {
    return fail('ARTIFACT_NOT_FOUND', 'Artifact not found');
  }

  broadcastArtifactUpdated(ctx, detail.artifact);

  return buildArtifactCardResult(detail.artifact);
}

async function handleGet(
  ctx: ArtifactToolContext,
  rawInput: unknown,
): Promise<ArtifactToolResult> {
  const parsed = z.object(ArtifactGetShape).safeParse(rawInput ?? {});
  if (!parsed.success) {
    return fail('VALIDATION_ERROR', parsed.error.message);
  }
  const result = await ctx.repository.getArtifactForUser(
    ctx.userId,
    parsed.data.artifactId,
    parsed.data.version,
  );
  if (result.status === 'not_found') {
    return fail('ARTIFACT_NOT_FOUND', 'Artifact not found');
  }
  if (result.status === 'version_not_found') {
    return fail(
      'ARTIFACT_VERSION_NOT_FOUND',
      `Artifact revision v${parsed.data.version ?? ''} is not available`,
    );
  }
  return { ok: true, data: result.detail };
}

async function handleList(
  ctx: ArtifactToolContext,
  rawInput: unknown,
): Promise<ArtifactToolResult> {
  const parsed = z.object(ArtifactListShape).safeParse(rawInput ?? {});
  if (!parsed.success) {
    return fail('VALIDATION_ERROR', parsed.error.message);
  }
  const artifacts = await ctx.repository.listArtifactsByUserId(ctx.userId, {
    pinnedOnly: parsed.data.pinnedOnly,
    limit: parsed.data.limit,
  });
  return { ok: true, data: { artifacts } };
}

async function handlePin(
  ctx: ArtifactToolContext,
  rawInput: unknown,
): Promise<ArtifactToolResult> {
  const parsed = z.object(ArtifactPinShape).safeParse(rawInput ?? {});
  if (!parsed.success) {
    return fail('VALIDATION_ERROR', parsed.error.message);
  }
  const updated = await ctx.repository.setArtifactPinned(
    ctx.userId,
    parsed.data.artifactId,
    parsed.data.pinned,
  );
  if (!updated) {
    return fail('ARTIFACT_NOT_FOUND', 'Artifact not found');
  }

  // Pinning/unpinning must NOT carry runId/sourceSessionId so it never triggers auto-open
  broadcastArtifactUpdated(ctx, updated, false);

  return { ok: true, data: { artifact: updated } };
}

export function createArtifactToolDispatcher(
  ctx: ArtifactToolContext,
): ArtifactToolDispatcher {
  return {
    async invoke(toolName, rawInput) {
      switch (toolName) {
        case 'artifact_create':
          return handleCreate(ctx, rawInput);
        case 'artifact_update':
          return handleUpdate(ctx, rawInput);
        case 'artifact_get':
          return handleGet(ctx, rawInput);
        case 'artifact_list':
          return handleList(ctx, rawInput);
        case 'artifact_pin':
          return handlePin(ctx, rawInput);
      }
    },
  };
}

export function createArtifactMcpServer(
  ctx: ArtifactToolContext,
): McpSdkServerConfigWithInstance {
  const dispatcher = createArtifactToolDispatcher(ctx);

  return createSdkMcpServer({
    name: ARTIFACT_MCP_SERVER_NAME,
    version: '1.0.0',
    alwaysLoad: true,
    tools: [
      tool(
        'artifact_create',
        'Create a new versioned Artifact (html, markdown, svg, or mermaid) owned by the user. HTML/SVG run in a strict zero-network sandbox (inline CSS/JS only, no external CDN URLs). Pass pin: true to pin it immediately as a sidebar Space.',
        ArtifactCreateShape,
        async (args) => toMcpResult(await dispatcher.invoke('artifact_create', args)),
      ),
      tool(
        'artifact_update',
        'Publish a new revision (vN+1) for an existing Artifact owned by the user. Call artifact_get first if you need the current source content before editing.',
        ArtifactUpdateShape,
        async (args) => toMcpResult(await dispatcher.invoke('artifact_update', args)),
      ),
      tool(
        'artifact_get',
        'Fetch an Artifact’s metadata, available versions, and revision source content (defaults to latest version).',
        ArtifactGetShape,
        async (args) => toMcpResult(await dispatcher.invoke('artifact_get', args)),
      ),
      tool(
        'artifact_list',
        'List Artifacts owned by the user (metadata only; pass pinnedOnly: true to list pinned Spaces).',
        ArtifactListShape,
        async (args) => toMcpResult(await dispatcher.invoke('artifact_list', args)),
      ),
      tool(
        'artifact_pin',
        'Pin or unpin an Artifact as a sidebar Space (pinned: true | false).',
        ArtifactPinShape,
        async (args) => toMcpResult(await dispatcher.invoke('artifact_pin', args)),
      ),
    ],
  });
}

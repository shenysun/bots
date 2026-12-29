import {
  PORTABILITY_MAX_BUNDLE_BYTES,
  PORTABILITY_ROUTES,
  PortabilityExportQuerySchema,
  PortabilityImportRequestSchema,
  getUtf8ByteLength,
  type ImportMode,
  type PortabilityErrorDetails,
  type PortabilityLimitError,
  type PortableBundleV1,
} from '@bots/protocol';
import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import { buildContentDisposition } from '../attachments/signing.js';
import type { ServerEnv } from '../config/env.js';
import type { SessionOrchestrator } from '../orchestrator/session-orchestrator.js';
import {
  PortabilityArchivedBotError,
  PortabilityBundleTooLargeError,
  PortabilityCodecError,
  PortabilitySecretBlockedError,
  PortabilitySourceBotNotFoundError,
  buildImportPlan,
  buildPortableBundle,
  getRecommendedImportMode,
  parsePortableBundleText,
  type BuildPortableBundleResult,
} from '../portability/index.js';
import {
  DuplicateSkillSlugError,
  PortabilityImportBlockedError,
  SkillLimitExceededError,
  SkillValidationError,
  type ApplyWorkspaceBundleResult,
  type BotsRepository,
} from '../repositories/types.js';
import {
  broadcastUserRoutines,
  type WebhookUrlBuilder,
} from '../routines/routine-broadcast.js';
import { InvalidRoutineScheduleError } from '../routines/schedule.js';
import { formatSafetyBlockedErrorMessage } from '../skills/skill-secret-guard.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import { resolveSession, sendHttpError } from './auth.js';

// Allow headroom above 6 MiB for JSON envelope framing and newline escaping.
export const PORTABILITY_IMPORT_HTTP_BODY_LIMIT =
  PORTABILITY_MAX_BUNDLE_BYTES + 2 * 1024 * 1024;

export interface PortabilityRouteDeps {
  readonly env: ServerEnv;
  readonly repository: BotsRepository;
  readonly orchestrator: SessionOrchestrator;
  readonly registry: WsConnectionRegistry;
  readonly buildWebhookUrlForId?: WebhookUrlBuilder;
  readonly nowMs?: () => number;
}

interface ParsedImportPayload {
  readonly bundle: PortableBundleV1;
  readonly byteSize: number;
  readonly mode: ImportMode;
}

function buildBundleTooLargeError(actualBytes: number): PortabilityLimitError {
  return {
    code: 'bundle_too_large',
    message: `Bundle size (${actualBytes} bytes) exceeds the ${PORTABILITY_MAX_BUNDLE_BYTES}-byte (6 MiB) limit.`,
    actual: actualBytes,
    limit: PORTABILITY_MAX_BUNDLE_BYTES,
    unit: 'bytes',
  };
}

function sendPayloadTooLarge(
  reply: FastifyReply,
  actualBytes?: number,
): FastifyReply {
  if (actualBytes !== undefined) {
    const limitError = buildBundleTooLargeError(actualBytes);
    const details: PortabilityErrorDetails = { limitErrors: [limitError] };
    return sendHttpError(reply, 413, 'PAYLOAD_TOO_LARGE', limitError.message, details);
  }
  return sendHttpError(
    reply,
    413,
    'PAYLOAD_TOO_LARGE',
    `Request payload exceeds the ${PORTABILITY_MAX_BUNDLE_BYTES}-byte (6 MiB) bundle limit`,
  );
}

async function resolveExportForRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: PortabilityRouteDeps,
): Promise<BuildPortableBundleResult | null> {
  const auth = await resolveSession(request, deps.repository, deps.env.SESSION_SECRET);
  if (!auth) {
    sendHttpError(reply, 401, 'UNAUTHORIZED', 'Authentication required');
    return null;
  }
  const parsedQuery = PortabilityExportQuerySchema.safeParse(request.query);
  if (!parsedQuery.success) {
    sendHttpError(
      reply,
      400,
      'VALIDATION_ERROR',
      parsedQuery.error.issues[0]?.message ?? 'Invalid export query',
    );
    return null;
  }
  const { scope: exportScope, botId } = parsedQuery.data;
  try {
    const snapshot = await deps.repository.getPortabilitySnapshot(
      auth.user.id,
      exportScope,
      botId,
    );
    return buildPortableBundle(snapshot, { scope: exportScope, botId });
  } catch (err) {
    if (err instanceof PortabilitySourceBotNotFoundError) {
      sendHttpError(reply, 404, 'NOT_FOUND', 'Bot not found');
      return null;
    }
    if (err instanceof PortabilityArchivedBotError) {
      sendHttpError(reply, 422, 'VALIDATION_ERROR', 'Archived Bot cannot be exported');
      return null;
    }
    throw err;
  }
}

function parseImportRequestBody(
  request: FastifyRequest,
  reply: FastifyReply,
): ParsedImportPayload | null {
  const rawBody = request.body;
  if (
    rawBody !== null &&
    typeof rawBody === 'object' &&
    'content' in rawBody &&
    typeof (rawBody as { content?: unknown }).content === 'string'
  ) {
    const rawBytes = getUtf8ByteLength((rawBody as { content: string }).content);
    if (rawBytes > PORTABILITY_MAX_BUNDLE_BYTES) {
      sendPayloadTooLarge(reply, rawBytes);
      return null;
    }
  }

  const parsedEnvelope = PortabilityImportRequestSchema.safeParse(rawBody);
  if (!parsedEnvelope.success) {
    sendHttpError(
      reply,
      400,
      'VALIDATION_ERROR',
      parsedEnvelope.error.issues[0]?.message ?? 'Invalid import request body',
    );
    return null;
  }

  try {
    const parsedBundle = parsePortableBundleText(parsedEnvelope.data.content);
    const mode =
      parsedEnvelope.data.mode ?? getRecommendedImportMode(parsedBundle.bundle.scope);
    return { bundle: parsedBundle.bundle, byteSize: parsedBundle.byteSize, mode };
  } catch (err) {
    if (err instanceof PortabilityBundleTooLargeError) {
      sendPayloadTooLarge(reply, err.actualBytes);
      return null;
    }
    if (err instanceof PortabilityCodecError) {
      const details: PortabilityErrorDetails = {
        validationErrors: [{ code: 'schema_error', message: err.message.slice(0, 500) }],
      };
      sendHttpError(reply, 422, 'VALIDATION_ERROR', err.message, details);
      return null;
    }
    throw err;
  }
}

async function broadcastSettledImportState(
  deps: PortabilityRouteDeps,
  userId: string,
  applied: ApplyWorkspaceBundleResult,
): Promise<void> {
  // 1. Release all affected SessionLeases BEFORE emitting any WS event
  //    (CODING_STANDARDS.md §1: State-before-Broadcast).
  for (const botId of applied.affectedBotIdsForLeaseRelease) {
    await deps.orchestrator.releaseLeasesForBot(botId);
  }

  // 2. Read settled post-commit state and fan out over WebSocket.
  const hasBotChanges =
    applied.createdBotIds.length > 0 || applied.updatedBotIds.length > 0;
  const hasGroupChanges =
    applied.createdGroupIds.length > 0 || applied.updatedGroupIds.length > 0;
  const hasSkillChanges =
    applied.createdSkillIds.length > 0 || applied.updatedSkillIds.length > 0;
  const hasRoutineChanges =
    applied.createdRoutineIds.length > 0 || applied.updatedRoutineIds.length > 0;

  if (hasBotChanges) {
    const bots = await deps.repository.listBotsByUserId(userId);
    deps.registry.broadcastToUser(userId, 'bots.updated', { bots });
  }

  if (hasGroupChanges) {
    const groups = await deps.repository.listGroupsByUserId(userId);
    const groupById = new Map(groups.map((group) => [group.id, group]));
    for (const groupId of applied.createdGroupIds) {
      const group = groupById.get(groupId);
      if (group) {
        deps.registry.broadcastToUser(userId, 'groups.created', { group });
      }
    }
    for (const groupId of applied.updatedGroupIds) {
      const group = groupById.get(groupId);
      if (group) {
        deps.registry.broadcastToUser(userId, 'groups.updated', { group });
      }
    }
  }

  // Bot creation/update can change SkillDto.mountedBotIds even if no Skill row changed.
  if (hasSkillChanges || hasBotChanges) {
    const skills = await deps.repository.listSkillsByUserId(userId);
    deps.registry.broadcastToUser(userId, 'skills.updated', { skills });
  }

  if (hasRoutineChanges) {
    await broadcastUserRoutines(
      deps.repository,
      deps.registry,
      userId,
      deps.buildWebhookUrlForId,
    );
  }
}

export async function registerPortabilityRoutes(
  app: FastifyInstance,
  deps: PortabilityRouteDeps,
): Promise<void> {
  // Single-instance per-user in-flight guard for import/apply.
  const inFlightApplyUsers = new Set<string>();
  const getNow = (): Date => (deps.nowMs ? new Date(deps.nowMs()) : new Date());

  await app.register(async (scope) => {
    scope.setErrorHandler((error: FastifyError, _request, reply) => {
      if (error.statusCode === 413 || error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        return sendPayloadTooLarge(reply);
      }
      if (error.statusCode === 400) {
        return sendHttpError(
          reply,
          400,
          'BAD_REQUEST',
          error.message || 'Malformed request body',
        );
      }
      throw error;
    });

    scope.get(PORTABILITY_ROUTES.exportPreview, async (request, reply) => {
      const built = await resolveExportForRequest(request, reply, deps);
      if (!built) return reply;
      reply.header('cache-control', 'no-store');
      return reply.code(200).send(built.preview);
    });

    scope.get(PORTABILITY_ROUTES.exportDownload, async (request, reply) => {
      const built = await resolveExportForRequest(request, reply, deps);
      if (!built) return reply;

      const blockingFindings = built.preview.safetyFindings.filter(
        (f) => f.severity === 'block',
      );
      if (blockingFindings.length > 0) {
        const details: PortabilityErrorDetails = { findings: blockingFindings };
        return sendHttpError(
          reply,
          422,
          'VALIDATION_ERROR',
          formatSafetyBlockedErrorMessage('Workspace Bundle', blockingFindings),
          details,
        );
      }
      if (built.preview.byteSize > PORTABILITY_MAX_BUNDLE_BYTES) {
        const bundleTooLarge = built.preview.limitErrors.find(
          (e) => e.code === 'bundle_too_large',
        );
        const details: PortabilityErrorDetails = { limitErrors: built.preview.limitErrors };
        return sendHttpError(
          reply,
          413,
          'PAYLOAD_TOO_LARGE',
          bundleTooLarge?.message ??
            `Exported bundle exceeds the ${PORTABILITY_MAX_BUNDLE_BYTES}-byte (6 MiB) limit`,
          details,
        );
      }
      if (built.preview.limitErrors.length > 0) {
        const details: PortabilityErrorDetails = { limitErrors: built.preview.limitErrors };
        return sendHttpError(
          reply,
          422,
          'VALIDATION_ERROR',
          built.preview.limitErrors[0]!.message,
          details,
        );
      }

      reply.header('content-type', 'text/yaml; charset=utf-8');
      reply.header(
        'content-disposition',
        buildContentDisposition(built.preview.filename, 'attachment'),
      );
      reply.header('cache-control', 'no-store');
      reply.header('x-content-type-options', 'nosniff');
      return reply.code(200).send(built.yamlText);
    });

    scope.post(
      PORTABILITY_ROUTES.importPreview,
      { bodyLimit: PORTABILITY_IMPORT_HTTP_BODY_LIMIT },
      async (request, reply) => {
        const auth = await resolveSession(request, deps.repository, deps.env.SESSION_SECRET);
        if (!auth) {
          return sendHttpError(reply, 401, 'UNAUTHORIZED', 'Authentication required');
        }
        const parsed = parseImportRequestBody(request, reply);
        if (!parsed) return reply;

        const snapshot = await deps.repository.getPortabilitySnapshot(
          auth.user.id,
          'workspace',
        );
        const plan = buildImportPlan(
          snapshot,
          parsed.bundle,
          parsed.mode,
          getNow(),
          parsed.byteSize,
        );
        reply.header('cache-control', 'no-store');
        return reply.code(200).send(plan.preview);
      },
    );

    scope.post(
      PORTABILITY_ROUTES.importApply,
      { bodyLimit: PORTABILITY_IMPORT_HTTP_BODY_LIMIT },
      async (request, reply) => {
        const auth = await resolveSession(request, deps.repository, deps.env.SESSION_SECRET);
        if (!auth) {
          return sendHttpError(reply, 401, 'UNAUTHORIZED', 'Authentication required');
        }
        const parsed = parseImportRequestBody(request, reply);
        if (!parsed) return reply;

        if (inFlightApplyUsers.has(auth.user.id)) {
          return sendHttpError(
            reply,
            429,
            'RATE_LIMITED',
            'An import is already in progress for this account. Please retry shortly.',
          );
        }

        inFlightApplyUsers.add(auth.user.id);
        try {
          const applied = await deps.repository.applyWorkspaceBundle(auth.user.id, {
            bundle: parsed.bundle,
            mode: parsed.mode,
            now: getNow(),
          });
          await broadcastSettledImportState(deps, auth.user.id, applied);
          reply.header('cache-control', 'no-store');
          return reply.code(200).send(applied.result);
        } catch (err) {
          if (err instanceof PortabilitySecretBlockedError) {
            const details: PortabilityErrorDetails = { findings: [...err.findings] };
            return sendHttpError(reply, 422, 'VALIDATION_ERROR', err.message, details);
          }
          if (err instanceof PortabilityImportBlockedError) {
            const details: PortabilityErrorDetails = {
              ...(err.limitErrors.length > 0 ? { limitErrors: [...err.limitErrors] } : {}),
              ...(err.validationErrors.length > 0
                ? { validationErrors: [...err.validationErrors] }
                : {}),
            };
            return sendHttpError(reply, 422, 'VALIDATION_ERROR', err.message, details);
          }
          if (
            err instanceof SkillLimitExceededError ||
            err instanceof SkillValidationError ||
            err instanceof DuplicateSkillSlugError ||
            err instanceof InvalidRoutineScheduleError
          ) {
            return sendHttpError(reply, 422, 'VALIDATION_ERROR', err.message);
          }
          throw err;
        } finally {
          inFlightApplyUsers.delete(auth.user.id);
        }
      },
    );
  });
}

import { z } from 'zod';

export const ARTIFACT_STATE_MAX_BYTES = 64 * 1024;
export const ARTIFACT_STATE_MAX_DEPTH = 8;
export const ARTIFACT_STATE_MAX_WRITES_PER_SECOND = 20;
export const ARTIFACT_SELECTION_MAX_CHARS = 1000;
export const ARTIFACT_BRIDGE_CHANNEL = 'bots-state' as const;

const utf8Encoder = new TextEncoder();

export type JsonObject = Record<string, unknown>;

export function isPlainJsonObject(value: unknown): value is JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function getArtifactStateByteLength(json: string): number {
  return utf8Encoder.encode(json).byteLength;
}

function measureJsonDepth(value: unknown, seen: Set<object>): number {
  if (value === null || typeof value !== 'object') {
    return 0;
  }
  if (seen.has(value)) {
    return Number.POSITIVE_INFINITY;
  }
  seen.add(value);
  let maxChild = 0;
  if (Array.isArray(value)) {
    for (const item of value) {
      const d = measureJsonDepth(item, seen);
      if (d > maxChild) maxChild = d;
    }
  } else {
    for (const v of Object.values(value)) {
      const d = measureJsonDepth(v, seen);
      if (d > maxChild) maxChild = d;
    }
  }
  seen.delete(value);
  return 1 + maxChild;
}

function hasInvalidJsonNumber(value: unknown, seen: Set<object>): boolean {
  if (typeof value === 'number') {
    return !Number.isFinite(value);
  }
  if (value === null || typeof value !== 'object') {
    return false;
  }
  if (seen.has(value)) {
    return true;
  }
  seen.add(value);
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) {
    if (hasInvalidJsonNumber(child, seen)) {
      seen.delete(value);
      return true;
    }
  }
  seen.delete(value);
  return false;
}

export type ArtifactStateValidationResult =
  | { ok: true; value: JsonObject; json: string; byteLength: number }
  | {
      ok: false;
      code: 'ARTIFACT_STATE_INVALID' | 'ARTIFACT_STATE_TOO_LARGE';
      message: string;
    };

export function validateArtifactStateObject(
  value: unknown,
): ArtifactStateValidationResult {
  if (!isPlainJsonObject(value)) {
    return {
      ok: false,
      code: 'ARTIFACT_STATE_INVALID',
      message: 'Artifact state must be a plain JSON object',
    };
  }
  if (hasInvalidJsonNumber(value, new Set())) {
    return {
      ok: false,
      code: 'ARTIFACT_STATE_INVALID',
      message: 'Artifact state contains non-finite numbers or circular references',
    };
  }
  const depth = measureJsonDepth(value, new Set());
  if (!Number.isFinite(depth) || depth > ARTIFACT_STATE_MAX_DEPTH) {
    return {
      ok: false,
      code: 'ARTIFACT_STATE_INVALID',
      message: `Artifact state exceeds maximum nesting depth of ${ARTIFACT_STATE_MAX_DEPTH}`,
    };
  }
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    return {
      ok: false,
      code: 'ARTIFACT_STATE_INVALID',
      message: 'Artifact state is not valid JSON',
    };
  }
  const byteLength = getArtifactStateByteLength(json);
  if (byteLength > ARTIFACT_STATE_MAX_BYTES) {
    return {
      ok: false,
      code: 'ARTIFACT_STATE_TOO_LARGE',
      message: `Artifact state size (${byteLength} bytes) exceeds ${ARTIFACT_STATE_MAX_BYTES} bytes UTF-8 limit`,
    };
  }
  return {
    ok: true,
    value: JSON.parse(json) as JsonObject,
    json,
    byteLength,
  };
}

/**
 * RFC 7396 JSON Merge Patch restricted strictly to plain JSON object roots.
 * Does not mutate `target` or `patch`.
 */
export function applyJsonMergePatch(
  target: JsonObject,
  patch: JsonObject,
): JsonObject {
  const result: JsonObject = {};
  for (const [key, val] of Object.entries(target)) {
    result[key] = structuredClone(val);
  }
  for (const [key, patchVal] of Object.entries(patch)) {
    if (patchVal === null) {
      delete result[key];
    } else if (isPlainJsonObject(patchVal)) {
      const existing = result[key];
      const base = isPlainJsonObject(existing) ? existing : {};
      result[key] = applyJsonMergePatch(base, patchVal);
    } else {
      result[key] = structuredClone(patchVal);
    }
  }
  return result;
}

export const ArtifactStateObjectSchema = z.custom<JsonObject>(
  (val) => isPlainJsonObject(val),
  { message: 'Expected a plain JSON object' },
);

export const ArtifactStateDtoSchema = z.object({
  artifactId: z.string().min(1),
  version: z.number().int().nonnegative(),
  state: ArtifactStateObjectSchema,
  updatedBy: z.string().min(1).nullable(),
  updatedAt: z.string().nullable(),
});

export type ArtifactStateDto = z.infer<typeof ArtifactStateDtoSchema>;

export function createEmptyArtifactState(artifactId: string): ArtifactStateDto {
  return {
    artifactId,
    version: 0,
    state: {},
    updatedBy: null,
    updatedAt: null,
  };
}

export const ArtifactsStateGetParamsSchema = z.object({
  artifactId: z.string().min(1).max(128),
});

export const ArtifactsStateGetResultSchema = z.object({
  state: ArtifactStateDtoSchema,
});

export const ArtifactsStatePatchParamsSchema = z.object({
  artifactId: z.string().min(1).max(128),
  patch: ArtifactStateObjectSchema,
  expectedVersion: z.number().int().nonnegative().optional(),
});

export const ArtifactsStatePatchResultSchema = z.object({
  state: ArtifactStateDtoSchema,
});

/**
 * Intentionally omits `sourceSessionId` and `runId` so background Bot state
 * patches never trigger `shouldAutoOpenArtifactUpdate` focus hijacking.
 */
export const ArtifactsStateUpdatedPayloadSchema = z.object({
  state: ArtifactStateDtoSchema,
});

export type ArtifactsStateUpdatedPayload = z.infer<
  typeof ArtifactsStateUpdatedPayloadSchema
>;

export const ArtifactBridgeGuestMessageSchema = z.discriminatedUnion('type', [
  z.object({
    channel: z.literal(ARTIFACT_BRIDGE_CHANNEL),
    type: z.literal('ready'),
    artifactId: z.string().min(1),
    nonce: z.string().min(1),
  }),
  z.object({
    channel: z.literal(ARTIFACT_BRIDGE_CHANNEL),
    type: z.literal('state.get'),
    reqId: z.string().min(1),
    artifactId: z.string().min(1),
    nonce: z.string().min(1),
  }),
  z.object({
    channel: z.literal(ARTIFACT_BRIDGE_CHANNEL),
    type: z.literal('state.patch'),
    reqId: z.string().min(1),
    artifactId: z.string().min(1),
    nonce: z.string().min(1),
    patch: ArtifactStateObjectSchema,
    expectedVersion: z.number().int().nonnegative().optional(),
  }),
  z.object({
    channel: z.literal(ARTIFACT_BRIDGE_CHANNEL),
    type: z.literal('selection.changed'),
    artifactId: z.string().min(1),
    nonce: z.string().min(1),
    text: z.string().max(ARTIFACT_SELECTION_MAX_CHARS),
  }),
]);

export type ArtifactBridgeGuestMessage = z.infer<
  typeof ArtifactBridgeGuestMessageSchema
>;

export const ArtifactBridgeHostMessageSchema = z.discriminatedUnion('type', [
  z.object({
    channel: z.literal(ARTIFACT_BRIDGE_CHANNEL),
    type: z.literal('state.init'),
    artifactId: z.string().min(1),
    nonce: z.string().min(1),
    snapshot: ArtifactStateDtoSchema,
  }),
  z.object({
    channel: z.literal(ARTIFACT_BRIDGE_CHANNEL),
    type: z.literal('state.updated'),
    artifactId: z.string().min(1),
    nonce: z.string().min(1),
    snapshot: ArtifactStateDtoSchema,
  }),
  z.object({
    channel: z.literal(ARTIFACT_BRIDGE_CHANNEL),
    type: z.literal('state.result'),
    reqId: z.string().min(1),
    artifactId: z.string().min(1),
    nonce: z.string().min(1),
    ok: z.boolean(),
    snapshot: ArtifactStateDtoSchema.optional(),
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        details: z.unknown().optional(),
      })
      .optional(),
  }),
]);

export type ArtifactBridgeHostMessage = z.infer<
  typeof ArtifactBridgeHostMessageSchema
>;

export interface ArtifactStateWsMethodMap {
  'artifacts.state.get': {
    params: z.infer<typeof ArtifactsStateGetParamsSchema>;
    result: z.infer<typeof ArtifactsStateGetResultSchema>;
  };
  'artifacts.state.patch': {
    params: z.infer<typeof ArtifactsStatePatchParamsSchema>;
    result: z.infer<typeof ArtifactsStatePatchResultSchema>;
  };
}

export interface ArtifactStateWsEventMap {
  'artifacts.state.updated': z.infer<typeof ArtifactsStateUpdatedPayloadSchema>;
}

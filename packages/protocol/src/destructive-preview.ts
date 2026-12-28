import { z } from 'zod';
import {
  MAX_DELETE_PATHS,
  MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
  MAX_DELETE_PREVIEW_JSON_BYTES,
  MAX_DELETE_PREVIEW_SAMPLE_PATHS,
  sanitizeControlAndBidiText,
  utf8ByteLength,
} from './execution.js';

export const DestructiveDeleteModeSchema = z.enum(['trash', 'permanent']);
export type DestructiveDeleteMode = z.infer<typeof DestructiveDeleteModeSchema>;

export const DestructivePreviewTargetKindSchema = z.enum([
  'file',
  'dir',
  'symlink',
]);
export type DestructivePreviewTargetKind = z.infer<
  typeof DestructivePreviewTargetKindSchema
>;

export const DestructiveActionPreviewTargetSchema = z.object({
  path: z.string().min(1).max(MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS),
  kind: DestructivePreviewTargetKindSchema,
});
export type DestructiveActionPreviewTarget = z.infer<
  typeof DestructiveActionPreviewTargetSchema
>;

const DestructiveActionPreviewObjectSchema = z.object({
  mode: DestructiveDeleteModeSchema,
  targets: z.array(DestructiveActionPreviewTargetSchema).max(MAX_DELETE_PATHS),
  fileCount: z.number().int().nonnegative(),
  dirCount: z.number().int().nonnegative(),
  symlinkCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  samplePaths: z
    .array(z.string().min(1).max(MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS))
    .max(MAX_DELETE_PREVIEW_SAMPLE_PATHS),
  missingPaths: z
    .array(z.string().min(1).max(MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS))
    .max(MAX_DELETE_PATHS),
  truncated: z.boolean(),
});

export type DestructiveActionPreview = z.infer<
  typeof DestructiveActionPreviewObjectSchema
>;

export function isDestructiveActionPreviewWithinBudget(
  preview: DestructiveActionPreview,
  maxBytes: number = MAX_DELETE_PREVIEW_JSON_BYTES,
): boolean {
  return utf8ByteLength(JSON.stringify(preview)) <= maxBytes;
}

export const DestructiveActionPreviewSchema =
  DestructiveActionPreviewObjectSchema.refine(
    (preview) => isDestructiveActionPreviewWithinBudget(preview),
    {
      message: `DestructiveActionPreview exceeds ${MAX_DELETE_PREVIEW_JSON_BYTES} byte serialized JSON limit`,
    },
  );

export function cloneDestructiveActionPreview(
  preview: DestructiveActionPreview,
): DestructiveActionPreview {
  return {
    ...preview,
    targets: preview.targets.map((target) => ({ ...target })),
    samplePaths: [...preview.samplePaths],
    missingPaths: [...preview.missingPaths],
  };
}

function sanitizeDisplayPath(
  raw: string,
  maxChars: number = MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
): string {
  const cleaned = sanitizeControlAndBidiText(raw, maxChars);
  return cleaned.length > 0 ? cleaned : '(path)';
}

/**
 * Sanitizes control/BiDi characters, bounds display path lengths to 256 chars,
 * and applies the 4-stage UTF-8 JSON budget trimmer (default 16 KiB).
 */
export function sanitizeDestructiveActionPreview(
  preview: DestructiveActionPreview,
  maxBytes: number = MAX_DELETE_PREVIEW_JSON_BYTES,
): DestructiveActionPreview {
  const candidate: DestructiveActionPreview = {
    mode: preview.mode,
    targets: preview.targets.slice(0, MAX_DELETE_PATHS).map((t) => ({
      path: sanitizeDisplayPath(t.path, MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS),
      kind: t.kind,
    })),
    fileCount: Math.max(0, Math.floor(preview.fileCount)),
    dirCount: Math.max(0, Math.floor(preview.dirCount)),
    symlinkCount: Math.max(0, Math.floor(preview.symlinkCount)),
    totalBytes: Math.max(0, Math.floor(preview.totalBytes)),
    samplePaths: preview.samplePaths
      .slice(0, MAX_DELETE_PREVIEW_SAMPLE_PATHS)
      .map((p) => sanitizeDisplayPath(p, MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS)),
    missingPaths: preview.missingPaths
      .slice(0, MAX_DELETE_PATHS)
      .map((p) => sanitizeDisplayPath(p, MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS)),
    truncated: Boolean(preview.truncated),
  };

  if (isDestructiveActionPreviewWithinBudget(candidate, maxBytes)) {
    return candidate;
  }

  while (
    candidate.samplePaths.length > 0 &&
    !isDestructiveActionPreviewWithinBudget(candidate, maxBytes)
  ) {
    candidate.samplePaths.pop();
  }
  while (
    candidate.missingPaths.length > 0 &&
    !isDestructiveActionPreviewWithinBudget(candidate, maxBytes)
  ) {
    candidate.missingPaths.pop();
  }
  for (const pathCap of [128, 64, 32]) {
    if (isDestructiveActionPreviewWithinBudget(candidate, maxBytes)) {
      return candidate;
    }
    candidate.targets = candidate.targets.map((t) => ({
      path: sanitizeDisplayPath(t.path, pathCap),
      kind: t.kind,
    }));
  }
  while (
    candidate.targets.length > 1 &&
    !isDestructiveActionPreviewWithinBudget(candidate, maxBytes)
  ) {
    candidate.targets.pop();
  }
  return candidate;
}

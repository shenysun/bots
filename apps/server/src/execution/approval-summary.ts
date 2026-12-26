import {
  cloneDestructiveActionPreview,
  isDestructiveActionPreviewWithinBudget,
  MAX_DELETE_PATHS,
  MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
  MAX_DELETE_PREVIEW_JSON_BYTES,
  MAX_DELETE_PREVIEW_SAMPLE_PATHS,
  sanitizeControlAndBidiText,
  type DestructiveActionPreview,
} from '@bots/protocol';

const MAX_SUMMARY_CHARS = 120;
const MAX_PREVIEW_FIELD_CHARS = 1_024;
const MAX_PREVIEW_JSON_CHARS = 4_096;
const MAX_PREVIEW_DEPTH = 4;

// eslint-disable-next-line no-control-regex
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/**
 * Strips control/BiDi characters, collapses whitespace to single spaces, and
 * truncates to `maxChars` so summaries are safe for UI cards and OS alerts.
 */
export function sanitizeApprovalSummaryText(
  raw: string,
  maxChars = MAX_SUMMARY_CHARS,
): string {
  return sanitizeControlAndBidiText(raw, maxChars);
}

function sanitizeDisplayPath(
  raw: string,
  maxChars = MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
): string {
  const cleaned = sanitizeControlAndBidiText(raw, maxChars);
  return cleaned.length > 0 ? cleaned : '(path)';
}

function formatByteSize(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe < 1024) return `${Math.floor(safe)} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  if (safe < 1024 * 1024 * 1024) return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
  return `${(safe / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function extractTargetBasename(rawPath: string): string {
  const cleaned = sanitizeControlAndBidiText(
    rawPath,
    MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
  ).replace(/[\\/]+$/, '');
  if (!cleaned) return 'target';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

function formatTargetLabel(paths: readonly string[]): string {
  if (paths.length === 0) return '';
  const first = extractTargetBasename(paths[0]!);
  return paths.length > 1 ? `${first} (+${paths.length - 1})` : first;
}

function summarizeDeletePath(
  args: Record<string, unknown>,
  destructivePreview?: DestructiveActionPreview,
): string {
  if (!destructivePreview) {
    const modeLabel = args.permanent === true ? 'PERMANENT DELETE' : 'Trash';
    const rawPaths = Array.isArray(args.paths)
      ? args.paths.filter((p): p is string => typeof p === 'string')
      : [];
    const targetLabel = formatTargetLabel(rawPaths);
    return sanitizeApprovalSummaryText(
      targetLabel ? `${modeLabel}: ${targetLabel}` : `${modeLabel} delete_path`,
    );
  }

  const modeLabel =
    destructivePreview.mode === 'permanent' ? 'PERMANENT DELETE' : 'Trash';
  const plus = destructivePreview.truncated ? '+' : '';
  const counts: string[] = [];
  if (destructivePreview.fileCount > 0) {
    const plural = destructivePreview.fileCount === 1 && !destructivePreview.truncated ? 'file' : 'files';
    counts.push(`${destructivePreview.fileCount}${plus} ${plural}`);
  }
  if (destructivePreview.dirCount > 0) {
    const plural = destructivePreview.dirCount === 1 && !destructivePreview.truncated ? 'dir' : 'dirs';
    counts.push(`${destructivePreview.dirCount}${plus} ${plural}`);
  }
  if (destructivePreview.symlinkCount > 0) {
    const plural = destructivePreview.symlinkCount === 1 && !destructivePreview.truncated ? 'symlink' : 'symlinks';
    counts.push(`${destructivePreview.symlinkCount}${plus} ${plural}`);
  }
  if (counts.length === 0) {
    const n = destructivePreview.targets.length;
    counts.push(`${n}${plus} ${n === 1 && !destructivePreview.truncated ? 'item' : 'items'}`);
  }

  const sizeLabel = `${formatByteSize(destructivePreview.totalBytes)}${plus}`;
  const detailPart = destructivePreview.truncated
    ? `${sizeLabel}, truncated`
    : sizeLabel;
  const header = `${modeLabel} ${counts.join(', ')} (${detailPart})`;
  const targetLabel = formatTargetLabel(
    destructivePreview.targets.map((t) => t.path),
  );
  if (!targetLabel) {
    return sanitizeApprovalSummaryText(header);
  }
  const remaining = MAX_SUMMARY_CHARS - header.length - 2;
  if (remaining < 4) {
    return sanitizeApprovalSummaryText(header);
  }
  return sanitizeApprovalSummaryText(
    `${header}: ${sanitizeControlAndBidiText(targetLabel, remaining)}`,
  );
}

/**
 * Sanitizes control/BiDi characters, bounds display path lengths to 256 chars,
 * and enforces the 16 KiB serialized JSON budget for `DestructiveActionPreview`.
 */
export function sanitizeDestructiveActionPreview(
  preview: DestructiveActionPreview,
): DestructiveActionPreview {
  const build = (pathCap: number): DestructiveActionPreview => ({
    mode: preview.mode,
    targets: preview.targets.slice(0, MAX_DELETE_PATHS).map((t) => ({
      path: sanitizeDisplayPath(t.path, pathCap),
      kind: t.kind,
    })),
    fileCount: Math.max(0, Math.floor(preview.fileCount)),
    dirCount: Math.max(0, Math.floor(preview.dirCount)),
    symlinkCount: Math.max(0, Math.floor(preview.symlinkCount)),
    totalBytes: Math.max(0, Math.floor(preview.totalBytes)),
    samplePaths: preview.samplePaths
      .slice(0, MAX_DELETE_PREVIEW_SAMPLE_PATHS)
      .map((p) => sanitizeDisplayPath(p, pathCap)),
    missingPaths: preview.missingPaths
      .slice(0, MAX_DELETE_PATHS)
      .map((p) => sanitizeDisplayPath(p, pathCap)),
    truncated: Boolean(preview.truncated),
  });

  const candidate = build(MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS);
  if (isDestructiveActionPreviewWithinBudget(candidate, MAX_DELETE_PREVIEW_JSON_BYTES)) {
    return candidate;
  }

  while (
    candidate.samplePaths.length > 0 &&
    !isDestructiveActionPreviewWithinBudget(candidate, MAX_DELETE_PREVIEW_JSON_BYTES)
  ) {
    candidate.samplePaths.pop();
  }
  while (
    candidate.missingPaths.length > 0 &&
    !isDestructiveActionPreviewWithinBudget(candidate, MAX_DELETE_PREVIEW_JSON_BYTES)
  ) {
    candidate.missingPaths.pop();
  }
  for (const pathCap of [128, 64, 32]) {
    if (isDestructiveActionPreviewWithinBudget(candidate, MAX_DELETE_PREVIEW_JSON_BYTES)) {
      return candidate;
    }
    candidate.targets = candidate.targets.map((t) => ({
      path: sanitizeDisplayPath(t.path, pathCap),
      kind: t.kind,
    }));
  }
  while (
    candidate.targets.length > 1 &&
    !isDestructiveActionPreviewWithinBudget(candidate, MAX_DELETE_PREVIEW_JSON_BYTES)
  ) {
    candidate.targets.pop();
  }
  return candidate;
}

/** Returns a deep-cloned, deeply frozen copy of a `DestructiveActionPreview`. */
export function freezeDestructiveActionPreview(
  preview: DestructiveActionPreview,
): DestructiveActionPreview {
  const cloned = cloneDestructiveActionPreview(preview);
  return Object.freeze({
    ...cloned,
    targets: Object.freeze(cloned.targets.map((t) => Object.freeze(t))) as DestructiveActionPreview['targets'],
    samplePaths: Object.freeze(cloned.samplePaths) as string[],
    missingPaths: Object.freeze(cloned.missingPaths) as string[],
  });
}

/** Produces a concise, sanitized summary for an approval prompt. */
export function summarizeApprovalToolCall(
  tool: string,
  args: Record<string, unknown>,
  destructivePreview?: DestructiveActionPreview,
): string {
  if (tool === 'delete_path') {
    return summarizeDeletePath(args, destructivePreview);
  }
  if (tool === 'shell' && typeof args.command === 'string') {
    return sanitizeApprovalSummaryText(args.command);
  }
  if (
    (tool === 'write_file' || tool === 'edit_file') &&
    typeof args.path === 'string'
  ) {
    return sanitizeApprovalSummaryText(`${tool} ${args.path}`);
  }
  if (tool === 'browser_act' && typeof args.action === 'string') {
    const detail =
      typeof args.ref === 'string'
        ? `ref=${args.ref}`
        : typeof args.key === 'string'
          ? args.key
          : typeof args.direction === 'string'
            ? args.direction
            : '';
    return sanitizeApprovalSummaryText(
      detail ? `browser_act ${args.action} ${detail}` : `browser_act ${args.action}`,
    );
  }
  if (tool === 'browser_request_handoff' && typeof args.reason === 'string') {
    return sanitizeApprovalSummaryText(args.reason);
  }
  if (tool === 'memory_save') {
    const scope = typeof args.scope === 'string' ? args.scope : 'user';
    const content = typeof args.content === 'string' ? args.content : '';
    return sanitizeApprovalSummaryText(
      content ? `memory_save (${scope}): ${content}` : `memory_save (${scope})`,
    );
  }
  if (tool === 'memory_delete') {
    const scope = typeof args.scope === 'string' ? args.scope : 'user';
    const memoryId = typeof args.memoryId === 'string' ? args.memoryId : '';
    return sanitizeApprovalSummaryText(
      memoryId ? `memory_delete (${scope}) ${memoryId}` : `memory_delete (${scope})`,
    );
  }
  if (tool === 'update_self_bot') {
    const target = typeof args.botId === 'string' ? ` bot=${args.botId}` : '';
    const fields = ['systemPrompt', 'memoryNotes'].filter(
      (key) => args[key] !== undefined,
    );
    const fieldPart = fields.length > 0 ? ` (${fields.join(', ')})` : '';
    return sanitizeApprovalSummaryText(`update_self_bot${target}${fieldPart}`);
  }
  if (tool === 'reset_self_bot' || tool === 'delete_bot') {
    const target = typeof args.botId === 'string' ? ` bot=${args.botId}` : '';
    return sanitizeApprovalSummaryText(`${tool}${target}`);
  }
  return sanitizeApprovalSummaryText(tool);
}

function sanitizePreviewString(
  raw: string,
  maxChars: number,
  strictCap: boolean,
): string {
  if (strictCap) {
    return sanitizeControlAndBidiText(raw, maxChars);
  }
  const cleaned = raw.replace(CONTROL_AND_BIDI_RE, ' ');
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  const omitted = cleaned.length - maxChars;
  return `${cleaned.slice(0, maxChars)}... [truncated ${omitted} chars]`;
}

function truncatePreviewValue(
  value: unknown,
  depth: number,
  maxFieldChars: number,
  strictCap: boolean,
): unknown {
  if (typeof value === 'string') {
    return sanitizePreviewString(value, maxFieldChars, strictCap);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_PREVIEW_DEPTH) {
    return '[truncated]';
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, 20)
      .map((item) =>
        truncatePreviewValue(item, depth + 1, maxFieldChars, strictCap),
      );
    return value.length > 20 ? [...items, `... (${value.length - 20} more)`] : items;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, 20)
      .map(([k, v]) => [
        sanitizeControlAndBidiText(k, 128),
        truncatePreviewValue(v, depth + 1, maxFieldChars, strictCap),
      ]),
  );
}

/**
 * Creates a bounded immutable preview of tool arguments safe to broadcast over
 * `/ws` and retain in `RunBuffer` without amplifying large file write payloads
 * or smuggling control/BiDi override characters.
 */
export function sanitizeApprovalInputPreview(
  args: Record<string, unknown>,
  tool?: string,
): Record<string, unknown> {
  const isDeletePath = tool === 'delete_path';
  const maxFieldChars = isDeletePath
    ? MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS
    : MAX_PREVIEW_FIELD_CHARS;
  const candidate = truncatePreviewValue(
    args,
    0,
    maxFieldChars,
    isDeletePath,
  ) as Record<string, unknown>;
  try {
    const serialized = JSON.stringify(candidate);
    if (serialized.length <= MAX_PREVIEW_JSON_CHARS) {
      return candidate;
    }
  } catch {
    return { truncated: true };
  }
  return {
    ...(typeof args.path === 'string'
      ? { path: sanitizeApprovalSummaryText(args.path, 256) }
      : {}),
    ...(typeof args.command === 'string'
      ? { command: sanitizeApprovalSummaryText(args.command, 512) }
      : {}),
    ...(Array.isArray(args.paths)
      ? {
          paths: args.paths
            .filter((p): p is string => typeof p === 'string')
            .slice(0, 5)
            .map((p) =>
              sanitizeControlAndBidiText(p, MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS),
            ),
        }
      : {}),
    truncated: true,
  };
}

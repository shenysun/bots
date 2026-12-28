import {
  CONTROL_AND_BIDI_RE,
  cloneDestructiveActionPreview,
  MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
  sanitizeControlAndBidiText,
  sanitizeDestructiveActionPreview,
  type DestructiveActionPreview,
  type ExecutionApprovalCategory,
} from '@bots/protocol';

export { sanitizeDestructiveActionPreview };

const MAX_SUMMARY_CHARS = 120;
const MAX_PREVIEW_FIELD_CHARS = 1_024;
const MAX_PREVIEW_JSON_CHARS = 4_096;
const MAX_SECRET_NAMES = 20;
const MAX_PREVIEW_DEPTH = 4;

/** Extracts deduplicated, sanitized secret names declared on tool args. */
export function extractApprovalSecretNames(
  args: Record<string, unknown>,
): string[] {
  const raw = args.secrets;
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = sanitizeApprovalSummaryText(item, 64);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    names.push(cleaned);
    if (names.length >= MAX_SECRET_NAMES) break;
  }
  return names;
}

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

function formatPresentFields(
  args: Record<string, unknown>,
  keys: readonly string[],
): string {
  const present = keys.filter((key) => args[key] !== undefined);
  return present.length > 0 ? ` (${present.join(', ')})` : '';
}

/** Produces a concise, sanitized summary for an approval prompt. */
export function summarizeApprovalToolCall(
  tool: string,
  args: Record<string, unknown>,
  categoryOrPreview?: ExecutionApprovalCategory | DestructiveActionPreview,
  destructivePreviewArg?: DestructiveActionPreview,
): string {
  const category =
    typeof categoryOrPreview === 'string' ? categoryOrPreview : undefined;
  const destructivePreview =
    typeof categoryOrPreview === 'object' && categoryOrPreview !== null
      ? categoryOrPreview
      : destructivePreviewArg;
  if (
    (category === 'human_handoff' || tool === 'browser_request_handoff') &&
    typeof args.reason === 'string'
  ) {
    return sanitizeApprovalSummaryText(args.reason);
  }
  if (tool === 'delete_path') {
    return summarizeDeletePath(args, destructivePreview);
  }
  if (tool === 'shell' && typeof args.command === 'string') {
    const secretNames = extractApprovalSecretNames(args);
    return sanitizeApprovalSummaryText(
      secretNames.length > 0
        ? `[secrets: ${secretNames.join(', ')}] ${args.command}`
        : args.command,
    );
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
  if (tool === 'run_budget') {
    if (typeof args.summary === 'string' && args.summary.trim().length > 0) {
      return sanitizeApprovalSummaryText(args.summary);
    }
    const reason = typeof args.reason === 'string' ? args.reason : '';
    const toolName = typeof args.toolName === 'string' ? args.toolName : 'tool';
    if (reason === 'step_cap') {
      const used = typeof args.stepsUsed === 'number' ? args.stepsUsed : undefined;
      const cap = typeof args.stepCap === 'number' ? args.stepCap : undefined;
      return sanitizeApprovalSummaryText(
        used !== undefined && cap !== undefined
          ? `Run budget: step cap reached (${used}/${cap})`
          : 'Run budget: step cap reached',
      );
    }
    if (reason === 'loop_identical_call') {
      return sanitizeApprovalSummaryText(`Loop detected: repeated ${toolName} call`);
    }
    if (reason === 'loop_consecutive_errors') {
      return sanitizeApprovalSummaryText(
        `Loop detected: consecutive tool errors (${toolName})`,
      );
    }
    return sanitizeApprovalSummaryText('Run budget pause');
  }
  if (tool === 'update_self_bot') {
    const target = typeof args.botId === 'string' ? ` bot=${args.botId}` : '';
    const fieldPart = formatPresentFields(args, [
      'systemPrompt',
      'memoryNotes',
      'maxSteps',
      'maxSpendUsd',
    ]);
    return sanitizeApprovalSummaryText(`update_self_bot${target}${fieldPart}`);
  }
  if (tool === 'create_bot' || tool === 'create_routine') {
    const name =
      typeof args.name === 'string' && args.name.trim().length > 0
        ? ` ${args.name.trim()}`
        : '';
    const fieldPart = formatPresentFields(args, ['maxSteps', 'maxSpendUsd']);
    return sanitizeApprovalSummaryText(`${tool}${name}${fieldPart}`);
  }
  if (tool === 'update_routine') {
    const target =
      typeof args.routineId === 'string' ? ` routine=${args.routineId}` : '';
    const fieldPart = formatPresentFields(args, ['maxSteps', 'maxSpendUsd']);
    return sanitizeApprovalSummaryText(`update_routine${target}${fieldPart}`);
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
  const { secretEnv: _omittedSecretEnv, ...safeArgs } = args;
  const isDeletePath = tool === 'delete_path';
  const maxFieldChars = isDeletePath
    ? MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS
    : MAX_PREVIEW_FIELD_CHARS;
  const candidate = truncatePreviewValue(
    safeArgs,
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
  const secrets = extractApprovalSecretNames(safeArgs);
  return {
    ...(typeof safeArgs.path === 'string'
      ? { path: sanitizeApprovalSummaryText(safeArgs.path, 256) }
      : {}),
    ...(typeof safeArgs.command === 'string'
      ? { command: sanitizeApprovalSummaryText(safeArgs.command, 512) }
      : {}),
    ...(secrets.length > 0 ? { secrets } : {}),
    ...(Array.isArray(safeArgs.paths)
      ? {
          paths: safeArgs.paths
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

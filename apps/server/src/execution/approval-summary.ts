import type { ExecutionApprovalCategory } from '@bots/protocol';

const MAX_SUMMARY_CHARS = 120;
const MAX_PREVIEW_FIELD_CHARS = 1_024;
const MAX_PREVIEW_JSON_CHARS = 4_096;
const MAX_SECRET_NAMES = 20;

// eslint-disable-next-line no-control-regex
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F‎‏‪-‮⁦-⁩]/g;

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
  const cleaned = raw
    .replace(CONTROL_AND_BIDI_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxChars - 3))}...`;
}

/** Produces a concise, sanitized summary for an approval prompt. */
export function summarizeApprovalToolCall(
  tool: string,
  args: Record<string, unknown>,
  category?: ExecutionApprovalCategory,
): string {
  if (
    (category === 'human_handoff' || tool === 'browser_request_handoff') &&
    typeof args.reason === 'string'
  ) {
    return sanitizeApprovalSummaryText(args.reason);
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

function truncatePreviewValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    if (value.length <= MAX_PREVIEW_FIELD_CHARS) {
      return value;
    }
    const omitted = value.length - MAX_PREVIEW_FIELD_CHARS;
    return `${value.slice(0, MAX_PREVIEW_FIELD_CHARS)}... [truncated ${omitted} chars]`;
  }
  if (depth >= 2 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, 20)
      .map((item) => truncatePreviewValue(item, depth + 1));
    return value.length > 20 ? [...items, `... (${value.length - 20} more)`] : items;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, 20)
      .map(([k, v]) => [k, truncatePreviewValue(v, depth + 1)]),
  );
}

/**
 * Creates a bounded immutable preview of tool arguments safe to broadcast over
 * `/ws` and retain in `RunBuffer` without amplifying large file write payloads.
 */
export function sanitizeApprovalInputPreview(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const { secretEnv: _omittedSecretEnv, ...safeArgs } = args;
  const candidate = truncatePreviewValue(safeArgs, 0) as Record<string, unknown>;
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
    truncated: true,
  };
}

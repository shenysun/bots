const MAX_SUMMARY_CHARS = 120;
const MAX_PREVIEW_FIELD_CHARS = 1_024;
const MAX_PREVIEW_JSON_CHARS = 4_096;

// eslint-disable-next-line no-control-regex
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F‎‏‪-‮⁦-⁩]/g;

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
): string {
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
    const fields = ['systemPrompt', 'memoryNotes', 'maxSteps', 'maxSpendUsd'].filter(
      (key) => args[key] !== undefined,
    );
    const fieldPart = fields.length > 0 ? ` (${fields.join(', ')})` : '';
    return sanitizeApprovalSummaryText(`update_self_bot${target}${fieldPart}`);
  }
  if (tool === 'create_bot' || tool === 'create_routine') {
    const name =
      typeof args.name === 'string' && args.name.trim().length > 0
        ? ` ${args.name.trim()}`
        : '';
    const fields = ['maxSteps', 'maxSpendUsd'].filter(
      (key) => args[key] !== undefined,
    );
    const fieldPart = fields.length > 0 ? ` (${fields.join(', ')})` : '';
    return sanitizeApprovalSummaryText(`${tool}${name}${fieldPart}`);
  }
  if (tool === 'update_routine') {
    const target =
      typeof args.routineId === 'string' ? ` routine=${args.routineId}` : '';
    const fields = ['maxSteps', 'maxSpendUsd'].filter(
      (key) => args[key] !== undefined,
    );
    const fieldPart = fields.length > 0 ? ` (${fields.join(', ')})` : '';
    return sanitizeApprovalSummaryText(`update_routine${target}${fieldPart}`);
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
  const candidate = truncatePreviewValue(args, 0) as Record<string, unknown>;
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
    truncated: true,
  };
}

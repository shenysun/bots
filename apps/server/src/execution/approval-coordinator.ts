import { randomUUID } from 'node:crypto';
import {
  EXECUTION_APPROVAL_TIMEOUT_MS,
  type ExecutionApprovalCategory,
  type ExecutionApprovalDecision,
  type ExecutionApprovalOutcome,
  type MachineToolName,
} from '@bots/protocol';
import { ExecutionTargetError } from './types.js';

const MAX_SETTLED_OUTCOMES = 2_000;
const MAX_EXEMPTIONS = 5_000;
const MAX_SUMMARY_CHARS = 120;
const MAX_PREVIEW_FIELD_CHARS = 1_024;
const MAX_PREVIEW_JSON_CHARS = 4_096;

const CONTROL_AND_BIDI_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F‎‏‪-‮⁦-⁩]/g;

export interface ApprovalCoordinatorOptions {
  readonly approvalTimeoutMs?: number;
  readonly now?: () => number;
}

export interface ApprovalRequestedNotice {
  readonly approvalId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly machineId: string;
  readonly machineLabel: string;
  readonly tool: MachineToolName;
  readonly category: ExecutionApprovalCategory;
  readonly summary: string;
  readonly input: Record<string, unknown>;
  readonly expiresAt: string;
}

export interface ApprovalResolvedNotice {
  readonly approvalId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly machineId: string;
  readonly category: ExecutionApprovalCategory;
  readonly outcome: ExecutionApprovalOutcome;
}

export interface RequestApprovalInput {
  readonly userId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly machineId: string;
  readonly machineLabel: string;
  readonly tool: MachineToolName;
  readonly args: Record<string, unknown>;
  readonly signal?: AbortSignal;
  readonly onRequested?: (notice: ApprovalRequestedNotice) => void;
  readonly onResolved?: (notice: ApprovalResolvedNotice) => void;
}

export interface ResolveApprovalInput {
  readonly userId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly approvalId: string;
  readonly decision: ExecutionApprovalDecision;
}

export interface ResolveApprovalResult {
  readonly resolved: boolean;
  readonly approvalId: string;
  readonly outcome?: ExecutionApprovalOutcome;
}

interface PendingApproval {
  readonly approvalId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly machineId: string;
  readonly category: ExecutionApprovalCategory;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupSignal: () => void;
  readonly onResolved?: (notice: ApprovalResolvedNotice) => void;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

interface ExemptionRecord {
  readonly userId: string;
  readonly threadId: string;
  readonly machineId: string;
  readonly category: ExecutionApprovalCategory;
}

interface SettledApprovalRecord {
  readonly userId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly outcome: ExecutionApprovalOutcome;
}

/**
 * Maps a Desktop Host tool name to its approval risk category, or `null` for
 * read-only tools that never require interactive approval.
 */
export function classifyToolApprovalCategory(
  tool: MachineToolName,
): ExecutionApprovalCategory | null {
  switch (tool) {
    case 'shell':
      return 'shell';
    case 'write_file':
    case 'edit_file':
      return 'file_write';
    case 'read_file':
    case 'list_directory':
    case 'find_files':
    case 'search_content':
      return null;
  }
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
  tool: MachineToolName,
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
  return tool;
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

function exemptionKey(record: ExemptionRecord): string {
  return JSON.stringify([
    record.userId,
    record.threadId,
    record.machineId,
    record.category,
  ]);
}

/**
 * Coordinates interactive cross-device execution approvals and thread-scoped
 * category exemptions for Desktop Host tools.
 */
export class ApprovalCoordinator {
  private readonly approvalTimeoutMs: number;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingApproval>();
  private readonly exemptions = new Map<string, ExemptionRecord>();
  private readonly settledOutcomes = new Map<string, SettledApprovalRecord>();

  constructor(options: ApprovalCoordinatorOptions = {}) {
    this.approvalTimeoutMs =
      options.approvalTimeoutMs ?? EXECUTION_APPROVAL_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  hasThreadExemption(
    userId: string,
    threadId: string,
    machineId: string,
    category: ExecutionApprovalCategory,
  ): boolean {
    return this.exemptions.has(
      exemptionKey({ userId, threadId, machineId, category }),
    );
  }

  async requestApproval(input: RequestApprovalInput): Promise<void> {
    if (input.signal?.aborted) {
      throw new ExecutionTargetError('EXECUTION_ERROR', 'Execution aborted');
    }
    const category = classifyToolApprovalCategory(input.tool);
    if (category === null) {
      return;
    }
    if (
      this.hasThreadExemption(
        input.userId,
        input.threadId,
        input.machineId,
        category,
      )
    ) {
      return;
    }
    return this.awaitInteractiveApproval(input, category);
  }

  resolveApproval(input: ResolveApprovalInput): ResolveApprovalResult {
    const entry = this.pending.get(input.approvalId);
    if (!entry) {
      const settled = this.settledOutcomes.get(input.approvalId);
      if (
        settled &&
        settled.userId === input.userId &&
        settled.threadId === input.threadId &&
        settled.runId === input.runId
      ) {
        return {
          resolved: false,
          approvalId: input.approvalId,
          outcome: settled.outcome,
        };
      }
      return { resolved: false, approvalId: input.approvalId };
    }
    if (
      entry.userId !== input.userId ||
      entry.threadId !== input.threadId ||
      entry.runId !== input.runId
    ) {
      return { resolved: false, approvalId: input.approvalId };
    }

    const outcome: ExecutionApprovalOutcome = input.decision;
    if (input.decision === 'allow_for_thread') {
      this.recordExemption({
        userId: entry.userId,
        threadId: entry.threadId,
        machineId: entry.machineId,
        category: entry.category,
      });
    }
    const err =
      input.decision === 'deny'
        ? new ExecutionTargetError('APPROVAL_DENIED', 'Execution denied by user.')
        : undefined;
    this.settlePending(entry.approvalId, outcome, err);
    return { resolved: true, approvalId: entry.approvalId, outcome };
  }

  invalidateMachine(userId: string, machineId: string, reason: string): void {
    this.clearExemptions(userId, { machineId });
    for (const entry of [...this.pending.values()]) {
      if (entry.userId === userId && entry.machineId === machineId) {
        this.settlePending(
          entry.approvalId,
          'cancelled',
          new ExecutionTargetError('SANDBOX_UNAVAILABLE', reason),
        );
      }
    }
  }

  invalidateThread(userId: string, threadId: string, reason: string): void {
    this.clearExemptions(userId, { threadId });
    for (const entry of [...this.pending.values()]) {
      if (entry.userId === userId && entry.threadId === threadId) {
        this.settlePending(
          entry.approvalId,
          'cancelled',
          new ExecutionTargetError('EXECUTION_ERROR', reason),
        );
      }
    }
  }

  dispose(): void {
    for (const entry of [...this.pending.values()]) {
      this.settlePending(
        entry.approvalId,
        'cancelled',
        new ExecutionTargetError('SANDBOX_UNAVAILABLE', 'Server shutting down'),
      );
    }
    this.exemptions.clear();
    this.settledOutcomes.clear();
  }

  private awaitInteractiveApproval(
    input: RequestApprovalInput,
    category: ExecutionApprovalCategory,
  ): Promise<void> {
    const approvalId = randomUUID();
    const expiresAt = new Date(this.now() + this.approvalTimeoutMs).toISOString();
    const summary = summarizeApprovalToolCall(input.tool, input.args);
    const inputPreview = sanitizeApprovalInputPreview(input.args);

    return new Promise<void>((resolve, reject) => {
      const onAbort = () =>
        this.settlePending(
          approvalId,
          'cancelled',
          new ExecutionTargetError('EXECUTION_ERROR', 'Execution aborted'),
        );
      input.signal?.addEventListener('abort', onAbort, { once: true });
      const cleanupSignal = () =>
        input.signal?.removeEventListener('abort', onAbort);

      const timer = setTimeout(
        () =>
          this.settlePending(
            approvalId,
            'timed_out',
            new ExecutionTargetError(
              'APPROVAL_TIMEOUT',
              `Execution approval for "${input.tool}" timed out after ${this.approvalTimeoutMs}ms.`,
            ),
          ),
        this.approvalTimeoutMs,
      );

      this.pending.set(approvalId, {
        approvalId,
        userId: input.userId,
        threadId: input.threadId,
        runId: input.runId,
        machineId: input.machineId,
        category,
        timer,
        cleanupSignal,
        onResolved: input.onResolved,
        resolve,
        reject,
      });

      try {
        input.onRequested?.({
          approvalId,
          userId: input.userId,
          threadId: input.threadId,
          runId: input.runId,
          machineId: input.machineId,
          machineLabel: input.machineLabel,
          tool: input.tool,
          category,
          summary,
          input: inputPreview,
          expiresAt,
        });
      } catch (err) {
        this.pending.delete(approvalId);
        clearTimeout(timer);
        cleanupSignal();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private settlePending(
    approvalId: string,
    outcome: ExecutionApprovalOutcome,
    err?: Error,
  ): void {
    const entry = this.pending.get(approvalId);
    if (!entry) return;
    this.pending.delete(approvalId);
    clearTimeout(entry.timer);
    entry.cleanupSignal();
    this.recordOutcome(approvalId, {
      userId: entry.userId,
      threadId: entry.threadId,
      runId: entry.runId,
      outcome,
    });
    entry.onResolved?.({
      approvalId,
      userId: entry.userId,
      threadId: entry.threadId,
      runId: entry.runId,
      machineId: entry.machineId,
      category: entry.category,
      outcome,
    });
    if (err) {
      entry.reject(err);
    } else {
      entry.resolve();
    }
  }

  private recordExemption(record: ExemptionRecord): void {
    const key = exemptionKey(record);
    this.exemptions.set(key, record);
    if (this.exemptions.size > MAX_EXEMPTIONS) {
      const oldest = this.exemptions.keys().next().value;
      if (oldest !== undefined) {
        this.exemptions.delete(oldest);
      }
    }
  }

  private recordOutcome(
    approvalId: string,
    record: SettledApprovalRecord,
  ): void {
    this.settledOutcomes.set(approvalId, record);
    if (this.settledOutcomes.size > MAX_SETTLED_OUTCOMES) {
      const oldest = this.settledOutcomes.keys().next().value;
      if (oldest !== undefined) {
        this.settledOutcomes.delete(oldest);
      }
    }
  }

  private clearExemptions(
    userId: string,
    match: { readonly threadId?: string; readonly machineId?: string },
  ): void {
    for (const [key, record] of [...this.exemptions.entries()]) {
      if (record.userId !== userId) continue;
      if (match.threadId !== undefined && record.threadId !== match.threadId) {
        continue;
      }
      if (
        match.machineId !== undefined &&
        record.machineId !== match.machineId
      ) {
        continue;
      }
      this.exemptions.delete(key);
    }
  }
}

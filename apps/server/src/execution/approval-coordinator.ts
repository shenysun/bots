import { randomUUID } from 'node:crypto';
import {
  BROWSER_LIVE_HANDOFF_TTL_MS, EXECUTION_APPROVAL_TIMEOUT_MS,
  cloneDestructiveActionPreview, isSessionExemptibleApprovalCategory,
  type AttentionItem, type DestructiveActionPreview, type ExecutionApprovalCategory,
  type ExecutionApprovalDecision, type ExecutionApprovalOutcome,
  type TaintSource,
} from '@bots/protocol';
import {
  freezeDestructiveActionPreview,
  sanitizeApprovalInputPreview,
  sanitizeApprovalSummaryText,
  sanitizeDestructiveActionPreview,
  summarizeApprovalToolCall,
} from './approval-summary.js';
import { ExecutionTargetError } from './types.js';

export {
  sanitizeApprovalInputPreview,
  sanitizeApprovalSummaryText,
  summarizeApprovalToolCall,
};

const MAX_SETTLED_OUTCOMES = 2_000;
const MAX_EXEMPTIONS = 5_000;
export const DEFAULT_EXEMPTION_IDLE_TTL_MS = 30 * 60 * 1_000;
export const HANDOFF_TIMEOUT_MS = BROWSER_LIVE_HANDOFF_TTL_MS;

export interface ApprovalCoordinatorOptions {
  readonly approvalTimeoutMs?: number;
  readonly exemptionIdleTtlMs?: number;
  readonly autoApproveAll?: boolean;
  readonly now?: () => number;
}

export interface ApprovalRequestedNotice {
  readonly approvalId: string; readonly userId: string; readonly sessionId: string;
  readonly runId: string; readonly machineId: string; readonly machineLabel: string;
  readonly tool: string; readonly category: ExecutionApprovalCategory;
  readonly summary: string; readonly input: Record<string, unknown>; readonly expiresAt: string;
  readonly taintSource?: TaintSource;
  readonly secretNames?: readonly string[];
  readonly destructivePreview?: DestructiveActionPreview;
}

export interface ApprovalResolvedNotice {
  readonly approvalId: string; readonly userId: string; readonly sessionId: string;
  readonly runId: string; readonly machineId: string;
  readonly category: ExecutionApprovalCategory; readonly outcome: ExecutionApprovalOutcome;
}

export interface RequestApprovalInput {
  readonly userId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly machineId: string;
  readonly machineLabel: string;
  readonly tool: string;
  readonly category?: ExecutionApprovalCategory;
  readonly timeoutMs?: number;
  readonly taintSource?: TaintSource;
  readonly secretNames?: readonly string[];
  readonly destructivePreview?: DestructiveActionPreview;
  readonly args: Record<string, unknown>;
  readonly signal?: AbortSignal;
  readonly onRequested?: (notice: ApprovalRequestedNotice) => void;
  readonly onResolved?: (notice: ApprovalResolvedNotice) => void;
}

export interface ResolveApprovalInput {
  readonly userId: string;
  readonly sessionId: string;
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
  readonly sessionId: string;
  readonly runId: string;
  readonly machineId: string;
  readonly machineLabel: string;
  readonly toolName: string;
  readonly category: ExecutionApprovalCategory;
  readonly summary: string;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly taintSource?: TaintSource;
  readonly secretNames?: readonly string[];
  readonly destructivePreview?: DestructiveActionPreview;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupSignal: () => void;
  readonly onResolved?: (notice: ApprovalResolvedNotice) => void;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

interface ExemptionScope {
  readonly userId: string;
  readonly sessionId: string;
  readonly machineId: string;
  readonly category: ExecutionApprovalCategory;
}

interface ExemptionRecord extends ExemptionScope {
  readonly lastUsedAt: number;
}

interface SettledApprovalRecord {
  readonly userId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly outcome: ExecutionApprovalOutcome;
}

/**
 * Maps a Desktop Host tool name to its approval risk category, or `null` for
 * read-only tools that never require interactive approval.
 */
export function classifyToolApprovalCategory(
  tool: string,
): ExecutionApprovalCategory | null {
  switch (tool) {
    case 'shell':
      return 'shell';
    case 'write_file':
    case 'edit_file':
      return 'file_write';
    case 'delete_path':
      return 'file_delete';
    case 'browser_act':
      return 'browser_action';
    case 'browser_request_handoff':
      return 'human_handoff';
    case 'read_file':
    case 'list_directory':
    case 'find_files':
    case 'search_content':
    case 'browser_navigate':
    case 'browser_snapshot':
    case 'browser_screenshot':
    case 'preview_delete':
      return null;
    default:
      throw new ExecutionTargetError(
        'VALIDATION_ERROR',
        `Unknown tool "${tool}" is not classified for execution approval.`,
      );
  }
}

function exemptionKey(s: ExemptionScope): string {
  return JSON.stringify([s.userId, s.sessionId, s.machineId, s.category]);
}

function normalizeSecretNames(
  names?: readonly string[],
): readonly string[] | undefined {
  if (!names || names.length === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const name of names) {
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique.length > 0 ? Object.freeze(unique) : undefined;
}

/**
 * Coordinates interactive cross-device execution approvals and session-scoped
 * category exemptions for Desktop Host tools.
 */
export class ApprovalCoordinator {
  private readonly approvalTimeoutMs: number;
  private readonly exemptionIdleTtlMs: number;
  private readonly autoApproveAll: boolean;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingApproval>();
  private readonly exemptions = new Map<string, ExemptionRecord>();
  private readonly settledOutcomes = new Map<string, SettledApprovalRecord>();

  constructor(options: ApprovalCoordinatorOptions = {}) {
    this.approvalTimeoutMs =
      options.approvalTimeoutMs ?? EXECUTION_APPROVAL_TIMEOUT_MS;
    this.exemptionIdleTtlMs =
      options.exemptionIdleTtlMs ?? DEFAULT_EXEMPTION_IDLE_TTL_MS;
    this.autoApproveAll = options.autoApproveAll ?? false;
    this.now = options.now ?? (() => Date.now());
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get timeoutMs(): number {
    return this.approvalTimeoutMs;
  }

  /** Returns immutable AttentionItem snapshots for `userId`, oldest first. */
  listPendingByUser(userId: string): readonly AttentionItem[] {
    const items: AttentionItem[] = [];
    for (const entry of this.pending.values()) {
      if (entry.userId !== userId) continue;
      items.push(
        Object.freeze({
          kind: 'execution_approval' as const,
          approvalId: entry.approvalId,
          sessionId: entry.sessionId,
          runId: entry.runId,
          machineId: entry.machineId,
          machineLabel: entry.machineLabel,
          toolName: entry.toolName,
          category: entry.category,
          summary: entry.summary,
          expiresAt: entry.expiresAt,
          createdAt: entry.createdAt,
          ...(entry.taintSource ? { taintSource: entry.taintSource } : {}),
          ...(entry.secretNames ? { secretNames: [...entry.secretNames] } : {}),
          ...(entry.destructivePreview
            ? {
                destructivePreview: freezeDestructiveActionPreview(
                  entry.destructivePreview,
                ),
              }
            : {}),
        }),
      );
    }
    items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.approvalId.localeCompare(b.approvalId));
    return Object.freeze(items);
  }

  hasSessionExemption(
    userId: string,
    sessionId: string,
    machineId: string,
    category: ExecutionApprovalCategory,
  ): boolean {
    if (!isSessionExemptibleApprovalCategory(category)) {
      return false;
    }
    const key = exemptionKey({ userId, sessionId, machineId, category });
    const record = this.exemptions.get(key);
    if (!record) {
      return false;
    }
    if (this.now() - record.lastUsedAt >= this.exemptionIdleTtlMs) {
      this.exemptions.delete(key);
      return false;
    }
    return true;
  }

  async requestApproval(input: RequestApprovalInput): Promise<void> {
    if (input.signal?.aborted) {
      throw new ExecutionTargetError('EXECUTION_ERROR', 'Execution aborted');
    }
    const category = input.category ?? classifyToolApprovalCategory(input.tool);
    if (category === null) {
      return;
    }
    // Opt-in YOLO mode skips all permission prompts while keeping human_handoff (CAPTCHA/login) interactive.
    if (this.autoApproveAll && category !== 'human_handoff') {
      return;
    }
    if (input.taintSource) {
      return this.awaitInteractiveApproval(input, category, input.taintSource);
    }
    if (normalizeSecretNames(input.secretNames)) {
      return this.awaitInteractiveApproval(input, category);
    }
    if (
      this.hasSessionExemption(
        input.userId,
        input.sessionId,
        input.machineId,
        category,
      )
    ) {
      this.recordExemption({
        userId: input.userId,
        sessionId: input.sessionId,
        machineId: input.machineId,
        category,
      });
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
        settled.sessionId === input.sessionId &&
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
      entry.sessionId !== input.sessionId ||
      entry.runId !== input.runId
    ) {
      return { resolved: false, approvalId: input.approvalId };
    }

    if (
      !isSessionExemptibleApprovalCategory(entry.category) &&
      input.decision === 'allow_for_session'
    ) {
      return { resolved: false, approvalId: input.approvalId };
    }
    if (entry.taintSource && input.decision === 'allow_for_session') {
      return { resolved: false, approvalId: input.approvalId };
    }
    if (entry.secretNames?.length && input.decision === 'allow_for_session') {
      return { resolved: false, approvalId: input.approvalId };
    }

    const outcome: ExecutionApprovalOutcome = input.decision;
    if (input.decision === 'allow_for_session') {
      this.recordExemption({
        userId: entry.userId,
        sessionId: entry.sessionId,
        machineId: entry.machineId,
        category: entry.category,
      });
    } else if (input.decision === 'deny') {
      this.exemptions.delete(
        exemptionKey({
          userId: entry.userId,
          sessionId: entry.sessionId,
          machineId: entry.machineId,
          category: entry.category,
        }),
      );
    }
    const err =
      input.decision === 'deny'
        ? new ExecutionTargetError('APPROVAL_DENIED', 'Execution denied by user.')
        : undefined;
    this.settlePending(entry.approvalId, outcome, err);
    return { resolved: true, approvalId: entry.approvalId, outcome };
  }

  invalidateMachine(
    userId: string,
    machineId: string,
    reason: string,
    options?: { readonly clearExemptions?: boolean },
  ): void {
    if (options?.clearExemptions !== false) {
      this.clearExemptions(userId, { machineId });
    }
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

  invalidateSession(userId: string, sessionId: string, reason: string): void {
    this.clearExemptions(userId, { sessionId });
    for (const entry of [...this.pending.values()]) {
      if (entry.userId === userId && entry.sessionId === sessionId) {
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
    taintSource?: TaintSource,
  ): Promise<void> {
    const approvalId = randomUUID();
    const createdAtMs = this.now();
    const createdAt = new Date(createdAtMs).toISOString();
    const timeoutMs =
      input.timeoutMs ??
      (category === 'human_handoff' ? HANDOFF_TIMEOUT_MS : this.approvalTimeoutMs);
    const expiresAt = new Date(createdAtMs + timeoutMs).toISOString();
    const secretNames = normalizeSecretNames(input.secretNames);
    const destructivePreview = input.destructivePreview
      ? freezeDestructiveActionPreview(
          sanitizeDestructiveActionPreview(input.destructivePreview),
        )
      : undefined;
    const summary = summarizeApprovalToolCall(
      input.tool,
      input.args,
      category,
      destructivePreview,
    );
    const inputPreview = sanitizeApprovalInputPreview(input.args, input.tool);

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
              `Execution approval for "${input.tool}" timed out after ${timeoutMs}ms.`,
            ),
          ),
        timeoutMs,
      );

      this.pending.set(approvalId, {
        approvalId,
        userId: input.userId,
        sessionId: input.sessionId,
        runId: input.runId,
        machineId: input.machineId,
        machineLabel: input.machineLabel,
        toolName: input.tool,
        category,
        summary,
        expiresAt,
        createdAt,
        ...(taintSource ? { taintSource } : {}),
        ...(secretNames ? { secretNames } : {}),
        ...(destructivePreview ? { destructivePreview } : {}),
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
          sessionId: input.sessionId,
          runId: input.runId,
          machineId: input.machineId,
          machineLabel: input.machineLabel,
          tool: input.tool,
          category,
          summary,
          input: inputPreview,
          expiresAt,
          ...(taintSource ? { taintSource } : {}),
          ...(secretNames ? { secretNames: [...secretNames] } : {}),
          ...(destructivePreview
            ? { destructivePreview: cloneDestructiveActionPreview(destructivePreview) }
            : {}),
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
      sessionId: entry.sessionId,
      runId: entry.runId,
      outcome,
    });
    entry.onResolved?.({
      approvalId,
      userId: entry.userId,
      sessionId: entry.sessionId,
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

  private recordExemption(scope: ExemptionScope): void {
    if (!isSessionExemptibleApprovalCategory(scope.category)) {
      return;
    }
    const key = exemptionKey(scope);
    this.exemptions.delete(key);
    this.exemptions.set(key, { ...scope, lastUsedAt: this.now() });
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
    match: { readonly sessionId?: string; readonly machineId?: string },
  ): void {
    for (const [key, record] of [...this.exemptions.entries()]) {
      if (record.userId !== userId) continue;
      if (match.sessionId !== undefined && record.sessionId !== match.sessionId) {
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

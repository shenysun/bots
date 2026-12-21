import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type {
  SubagentTaskProjection,
  SubagentTaskStatus,
} from '@bots/protocol';
import type { UserContentBlock } from './types.js';

export interface BackgroundTaskState {
  readonly taskId: string;
  readonly description?: string;
  readonly summary?: string;
  readonly taskType?: string;
}

export interface TaskStartedEventInput {
  readonly taskId: string;
  readonly description?: string;
  readonly taskType?: string;
  readonly ambient?: boolean;
}

export interface TaskUpdatedEventInput {
  readonly taskId: string;
  readonly isBackgrounded?: boolean;
  readonly status?: string;
  readonly description?: string;
  readonly ambient?: boolean;
}

export interface TaskProgressEventInput {
  readonly taskId: string;
  readonly summary?: string;
  readonly description?: string;
}

export interface TaskNotificationEventInput {
  readonly taskId: string;
  readonly status?: string;
}

function toTerminalStatus(raw?: string): SubagentTaskStatus {
  if (raw === 'failed') return 'failed';
  if (raw === 'killed' || raw === 'stopped') return 'stopped';
  return 'completed';
}

function defaultTitle(description?: string, taskType?: string): string {
  const trimmed = description?.trim();
  if (trimmed) return trimmed;
  if (taskType?.trim()) return taskType.trim();
  return '后台子任务';
}

/**
 * Tracks active non-ambient background subagent/tasks within a single Claude
 * Agent SDK query turn so the host keeps the input stream open until all
 * background tasks finish and also exposes structured task projections for UI.
 */
export class BackgroundTaskTracker {
  private tasks: ReadonlyMap<string, SubagentTaskProjection> = new Map();
  private ambientTaskIds: ReadonlySet<string> = new Set();

  onTaskStarted(input: TaskStartedEventInput): boolean {
    if (input.ambient) {
      this.ambientTaskIds = new Set([...this.ambientTaskIds, input.taskId]);
      return false;
    }
    const existing = this.tasks.get(input.taskId);
    if (existing && existing.status !== 'running') {
      return false;
    }
    const next = new Map(this.tasks);
    next.set(input.taskId, {
      taskId: input.taskId,
      title: defaultTitle(input.description, input.taskType),
      ...(existing?.summary ? { summary: existing.summary } : {}),
      status: 'running',
      startedAt: existing?.startedAt ?? new Date().toISOString(),
    });
    this.tasks = next;
    return true;
  }

  onTaskUpdated(input: TaskUpdatedEventInput): boolean {
    if (input.ambient || this.ambientTaskIds.has(input.taskId)) {
      this.ambientTaskIds = new Set([...this.ambientTaskIds, input.taskId]);
      return false;
    }
    if (
      input.status === 'completed' ||
      input.status === 'failed' ||
      input.status === 'killed' ||
      input.status === 'stopped'
    ) {
      return this.markTerminal(input.taskId, toTerminalStatus(input.status));
    }
    const existing = this.tasks.get(input.taskId);
    if (input.isBackgrounded && (!existing || existing.status === 'running')) {
      const next = new Map(this.tasks);
      next.set(input.taskId, {
        taskId: input.taskId,
        title: input.description?.trim() || existing?.title || defaultTitle(),
        ...(existing?.summary ? { summary: existing.summary } : {}),
        status: 'running',
        startedAt: existing?.startedAt ?? new Date().toISOString(),
      });
      this.tasks = next;
      return true;
    }
    if (input.description?.trim() && existing && existing.status === 'running') {
      const next = new Map(this.tasks);
      next.set(input.taskId, {
        ...existing,
        title: input.description.trim(),
      });
      this.tasks = next;
    }
    return false;
  }

  onTaskProgress(input: TaskProgressEventInput): string | undefined {
    if (this.ambientTaskIds.has(input.taskId)) {
      return undefined;
    }
    const summary = input.summary?.trim() || input.description?.trim();
    const existing = this.tasks.get(input.taskId);
    if (existing && summary) {
      const next = new Map(this.tasks);
      next.set(input.taskId, {
        ...existing,
        summary,
      });
      this.tasks = next;
    }
    return summary || undefined;
  }

  onTaskNotification(input: TaskNotificationEventInput): boolean {
    if (this.ambientTaskIds.has(input.taskId)) {
      return false;
    }
    return this.markTerminal(input.taskId, toTerminalStatus(input.status));
  }

  getTask(taskId: string): SubagentTaskProjection | undefined {
    return this.tasks.get(taskId);
  }

  getTasks(): readonly SubagentTaskProjection[] {
    return [...this.tasks.values()];
  }

  hasActiveTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (task.status === 'running') {
        return true;
      }
    }
    return false;
  }

  activeCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status === 'running') {
        count += 1;
      }
    }
    return count;
  }

  activeTaskIds(): readonly string[] {
    return [...this.tasks.values()]
      .filter((task) => task.status === 'running')
      .map((task) => task.taskId);
  }

  private markTerminal(taskId: string, status: SubagentTaskStatus): boolean {
    const existing = this.tasks.get(taskId);
    if (!existing) {
      return false;
    }
    const wasRunning = existing.status === 'running';
    const next = new Map(this.tasks);
    next.set(taskId, {
      ...existing,
      status,
      completedAt: existing.completedAt ?? new Date().toISOString(),
    });
    this.tasks = next;
    return wasRunning;
  }
}

export type TurnSettlementDecision = 'continue' | 'wait_for_background' | 'settle';

export interface TurnSettlementInput {
  readonly eventKind: 'result' | 'session_idle';
  readonly hasActiveBackgroundTasks: boolean;
  readonly hasSeenResult: boolean;
}

/**
 * Decides whether the runner should close the prompt input stream and settle
 * the current turn. When background subagents are still running on a `result`
 * event, we keep the stream open so Claude Agent SDK can deliver their
 * completion notifications and run the follow-up synthesis turn.
 */
export function decideTurnSettlement(
  input: TurnSettlementInput,
): TurnSettlementDecision {
  if (input.eventKind === 'result') {
    return input.hasActiveBackgroundTasks ? 'wait_for_background' : 'settle';
  }
  if (
    input.eventKind === 'session_idle' &&
    input.hasSeenResult &&
    !input.hasActiveBackgroundTasks
  ) {
    return 'settle';
  }
  return 'continue';
}

export interface SingleTurnPromptStream {
  readonly iterable: AsyncIterable<SDKUserMessage>;
  close(): void;
}

/**
 * Creates a single-message AsyncIterable prompt stream that stays open until
 * `close()` is called. Keeping the stream open prevents Claude Agent SDK from
 * exiting immediately after the first `result` while background subagents are
 * still in flight.
 */
export function createSingleTurnPromptStream(
  content: string | readonly UserContentBlock[],
  sessionId = '',
): SingleTurnPromptStream {
  const messageContent = typeof content === 'string' ? content : [...content];
  let closed = false;
  let resolveWait: (() => void) | null = null;

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    const wake = resolveWait;
    resolveWait = null;
    wake?.();
  };

  const iterable: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
      let sent = false;
      return {
        async next(): Promise<IteratorResult<SDKUserMessage>> {
          if (!sent) {
            sent = true;
            return {
              done: false,
              value: {
                type: 'user',
                message: {
                  role: 'user',
                  content: messageContent,
                },
                parent_tool_use_id: null,
                session_id: sessionId,
              },
            };
          }
          if (!closed) {
            await new Promise<void>((resolve) => {
              resolveWait = resolve;
            });
          }
          return { done: true, value: undefined };
        },
        async return(): Promise<IteratorResult<SDKUserMessage>> {
          close();
          return { done: true, value: undefined };
        },
      };
    },
  };

  return { iterable, close };
}

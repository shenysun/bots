import { randomUUID } from 'node:crypto';
import type {
  HookCallbackMatcher,
  Options,
  SDKMessage,
  query as sdkQuery,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  RunBudgetStopInfo,
  SubagentTaskProjection,
  ToolCallProjection,
} from '@bots/protocol';
import {
  ARTIFACT_ALLOWED_MCP_TOOLS,
  ARTIFACT_MCP_SERVER_NAME,
} from '../mcp/artifact-mcp.js';
import {
  COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS,
  COMPUTER_MCP_SERVER_NAME,
  COMPUTER_READONLY_ALLOWED_MCP_TOOLS,
} from '../mcp/computer-mcp.js';
import {
  SELF_CONFIG_ALLOWED_MCP_TOOLS,
  SELF_CONFIG_MCP_SERVER_NAME,
} from '../mcp/self-config-mcp.js';
import { summarizeToolCall } from '../transcript/projection.js';
import {
  BackgroundTaskTracker,
  createSingleTurnPromptStream,
  decideTurnSettlement,
} from './background-task-tracker.js';
import {
  createRunBudgetSdkHooks,
  extractQueryLocalCostUsd,
  resolveSdkMaxBudgetUsd,
  resolveSdkResultBudgetStop,
} from './run-budget-guard.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from './types.js';

export type SdkQueryFn = typeof sdkQuery;

export const BASE_HOST_DISALLOWED_TOOLS = [
  'Bash',
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'Glob',
  'Grep',
  'NotebookEdit',
  'TodoWrite',
  'KillShell',
  'BashOutput',
] as const;

export const SUBAGENT_TOOLS = ['Agent', 'TaskStop', 'SendMessage'] as const;

export const WEB_SEARCH_TOOLS = ['WebFetch', 'WebSearch'] as const;

export const HOST_DISALLOWED_TOOLS = [
  ...BASE_HOST_DISALLOWED_TOOLS,
  ...WEB_SEARCH_TOOLS,
] as const;

export function computeDisallowedTools(
  webSearchEnabled: boolean,
  executionEnabled: boolean = false,
): string[] {
  return [
    ...BASE_HOST_DISALLOWED_TOOLS,
    ...(webSearchEnabled ? [] : WEB_SEARCH_TOOLS),
    ...(executionEnabled ? [] : COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS),
  ];
}

export function computeAllowedTools(
  webSearchEnabled: boolean,
  executionEnabled: boolean = false,
): string[] {
  return [
    ...SUBAGENT_TOOLS,
    ...SELF_CONFIG_ALLOWED_MCP_TOOLS,
    ...ARTIFACT_ALLOWED_MCP_TOOLS,
    ...COMPUTER_READONLY_ALLOWED_MCP_TOOLS,
    ...(webSearchEnabled ? WEB_SEARCH_TOOLS : []),
    ...(executionEnabled ? COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS : []),
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function isSubagentMessage(msg: SDKMessage): boolean {
  if (!('parent_tool_use_id' in msg)) {
    return false;
  }
  return msg.parent_tool_use_id !== null && msg.parent_tool_use_id !== undefined;
}

function handleSystemMessage(
  msg: SDKMessage,
  tracker: BackgroundTaskTracker,
  hasSeenResult: boolean,
): {
  readonly statusText?: string;
  readonly task?: SubagentTaskProjection;
  readonly shouldSettle?: boolean;
} {
  const record = msg as Record<string, unknown>;
  const subtype = record.subtype;

  if (subtype === 'task_started') {
    const taskId = readOptionalString(record, 'task_id');
    if (!taskId) return {};
    const description = readOptionalString(record, 'description');
    const tracked = tracker.onTaskStarted({
      taskId,
      description,
      taskType: readOptionalString(record, 'task_type'),
      ambient: record.ambient === true,
    });
    const task = tracked ? tracker.getTask(taskId) : undefined;
    return {
      ...(tracked && description ? { statusText: description } : {}),
      ...(task ? { task } : {}),
    };
  }

  if (subtype === 'task_updated') {
    const taskId = readOptionalString(record, 'task_id');
    if (!taskId) return {};
    const patch = isRecord(record.patch) ? record.patch : {};
    const description = readOptionalString(patch, 'description');
    const changed = tracker.onTaskUpdated({
      taskId,
      isBackgrounded: patch.is_backgrounded === true,
      status: readOptionalString(patch, 'status'),
      description,
      ambient: record.ambient === true || patch.ambient === true,
    });
    const task = tracker.getTask(taskId);
    return {
      ...(changed && description ? { statusText: description } : {}),
      ...(task ? { task } : {}),
    };
  }

  if (subtype === 'task_progress') {
    const taskId = readOptionalString(record, 'task_id');
    if (!taskId) return {};
    const statusText = tracker.onTaskProgress({
      taskId,
      summary: readOptionalString(record, 'summary'),
      description: readOptionalString(record, 'description'),
    });
    const task = tracker.getTask(taskId);
    return {
      ...(statusText ? { statusText } : {}),
      ...(task ? { task } : {}),
    };
  }

  if (subtype === 'task_notification') {
    const taskId = readOptionalString(record, 'task_id');
    if (!taskId) return {};
    tracker.onTaskNotification({
      taskId,
      status: readOptionalString(record, 'status'),
    });
    const task = tracker.getTask(taskId);
    return task ? { task } : {};
  }

  if (subtype === 'session_state_changed' && record.state === 'idle') {
    const decision = decideTurnSettlement({
      eventKind: 'session_idle',
      hasActiveBackgroundTasks: tracker.hasActiveTasks(),
      hasSeenResult,
    });
    return decision === 'settle' ? { shouldSettle: true } : {};
  }

  return {};
}

export class ClaudeSdkInferenceRunner implements InferenceRunner {
  constructor(
    private readonly sdkEnv: {
      anthropicApiKey?: string;
      anthropicAuthToken?: string;
      anthropicBaseUrl?: string;
    } = {},
    private readonly queryFn?: SdkQueryFn,
  ) {}

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    const runQuery =
      this.queryFn ?? (await import('@anthropic-ai/claude-agent-sdk')).query;
    const abortController = new AbortController();
    const promptStream = createSingleTurnPromptStream(
      request.userContentBlocks && request.userContentBlocks.length > 0
        ? request.userContentBlocks
        : request.userMessage,
      request.resumeSessionId ?? '',
    );
    const onAbort = () => {
      promptStream.close();
      abortController.abort();
    };
    if (request.signal?.aborted) {
      onAbort();
    } else {
      request.signal?.addEventListener('abort', onAbort, { once: true });
    }

    const env: Record<string, string | undefined> = {
      ...process.env,
      CLAUDE_CONFIG_DIR: request.claudeConfigDir,
      ...(this.sdkEnv.anthropicApiKey
        ? { ANTHROPIC_API_KEY: this.sdkEnv.anthropicApiKey }
        : {}),
      ...(this.sdkEnv.anthropicAuthToken
        ? { ANTHROPIC_AUTH_TOKEN: this.sdkEnv.anthropicAuthToken }
        : {}),
      ...(this.sdkEnv.anthropicBaseUrl
        ? { ANTHROPIC_BASE_URL: this.sdkEnv.anthropicBaseUrl }
        : {}),
    };

    const effectiveMaxBudgetUsd = resolveSdkMaxBudgetUsd(
      request.maxBudgetUsd,
      request.runBudgetGuard,
    );
    const budgetHooks = request.runBudgetGuard
      ? createRunBudgetSdkHooks({
          guard: request.runBudgetGuard,
          runSignal: request.signal,
          parentAbortController: abortController,
          onBudgetStopAbort: () => promptStream.close(),
          approvalTimeoutMs: request.budgetApprovalTimeoutMs,
        })
      : undefined;
    const taintPreToolUse: HookCallbackMatcher[] = request.onExternalContentRead
      ? [{
          matcher: '^(WebFetch|WebSearch)$',
          hooks: [async (input) => {
            if (input.hook_event_name === 'PreToolUse' && (input.tool_name === 'WebFetch' || input.tool_name === 'WebSearch')) {
              request.onExternalContentRead?.('web');
            }
            return {};
          }],
        }]
      : [];
    const preToolUse = [...(budgetHooks?.PreToolUse ?? []), ...taintPreToolUse];
    const hooks: Options['hooks'] =
      budgetHooks || preToolUse.length > 0
        ? { ...budgetHooks, ...(preToolUse.length > 0 ? { PreToolUse: preToolUse } : {}) }
        : undefined;

    const mountedSkillSlugs = request.mountedSkillSlugs ?? [];
    const hasMountedSkills = mountedSkillSlugs.length > 0;
    const options: Options = {
      model: request.model,
      systemPrompt: request.systemPrompt,
      tools: [
        ...SUBAGENT_TOOLS,
        ...(request.bot.webSearchEnabled ? WEB_SEARCH_TOOLS : []),
        ...(hasMountedSkills ? ['Skill'] : []),
      ],
      disallowedTools: [...request.disallowedTools],
      allowedTools: [...request.allowedTools],
      mcpServers: {
        ...(request.externalMcpServers ?? {}),
        [SELF_CONFIG_MCP_SERVER_NAME]: request.selfConfigMcpServer,
        [COMPUTER_MCP_SERVER_NAME]: request.computerMcpServer,
        ...(request.artifactMcpServer
          ? { [ARTIFACT_MCP_SERVER_NAME]: request.artifactMcpServer }
          : {}),
      },
      settingSources: hasMountedSkills ? ['user'] : [],
      ...(hasMountedSkills ? { skills: [...mountedSkillSlugs] } : {}),
      // ADR-0001: never execute inline !`cmd` shell syntax from user-authored SKILL.md on the cloud Brain host.
      settings: { disableSkillShellExecution: true },
      strictMcpConfig: true,
      permissionMode: request.canUseTool ? 'default' : 'dontAsk',
      ...(request.canUseTool ? { canUseTool: request.canUseTool } : {}),
      ...(hooks ? { hooks } : {}),
      ...(effectiveMaxBudgetUsd !== undefined
        ? { maxBudgetUsd: effectiveMaxBudgetUsd }
        : {}),
      includePartialMessages: true,
      agentProgressSummaries: true,
      sessionStore: request.sessionStore,
      cwd: request.claudeConfigDir,
      env,
      abortController,
      ...(request.resumeSessionId ? { resume: request.resumeSessionId } : {}),
    };

    const query = runQuery({
      prompt: promptStream.iterable,
      options,
    });

    const tracker = new BackgroundTaskTracker();
    let hasSeenResult = false;
    let emittedSessionId = request.resumeSessionId;
    let accumulatedThinking = '';
    let accumulatedText = '';
    let streamedTextInCurrentMessage = false;
    let queryLocalCostUsd: number | undefined;
    let latchedBudgetStop: RunBudgetStopInfo | null = null;
    const toolCalls: ToolCallProjection[] = [];

    try {
      try {
        for await (const msg of query as AsyncIterable<SDKMessage>) {
          if (request.runBudgetGuard?.getBudgetStop() || latchedBudgetStop) {
            break;
          }
          if (isSubagentMessage(msg)) {
            continue;
          }

          if (
            'session_id' in msg &&
            typeof msg.session_id === 'string' &&
            msg.session_id.length > 0 &&
            msg.session_id !== emittedSessionId
          ) {
            emittedSessionId = msg.session_id;
            yield { type: 'session_id', sessionId: msg.session_id };
          }

          if (msg.type === 'system') {
            const outcome = handleSystemMessage(msg, tracker, hasSeenResult);
            if (outcome.task) {
              yield { type: 'subagent_updated', task: outcome.task };
            }
            if (outcome.statusText) {
              yield { type: 'progress', statusText: outcome.statusText };
            }
            if (outcome.shouldSettle) {
              promptStream.close();
            }
            continue;
          }

          if (msg.type === 'result') {
            hasSeenResult = true;
            const localCost = extractQueryLocalCostUsd(msg, request.resumeSessionId);
            if (localCost !== undefined) queryLocalCostUsd = localCost;
            const resultStop = resolveSdkResultBudgetStop({
              msg,
              guard: request.runBudgetGuard,
              observedToolCalls: toolCalls.length,
              maxBudgetUsd: effectiveMaxBudgetUsd,
              queryLocalCostUsd,
            });
            if (resultStop) {
              latchedBudgetStop = latchedBudgetStop ?? resultStop;
              promptStream.close();
              continue;
            }
            const decision = decideTurnSettlement({
              eventKind: 'result',
              hasActiveBackgroundTasks: tracker.hasActiveTasks(),
              hasSeenResult,
            });
            if (decision === 'settle') promptStream.close();
            continue;
          }

        if (msg.type === 'stream_event' && isRecord(msg.event)) {
          const event = msg.event;
          if (event.type === 'message_start') {
            streamedTextInCurrentMessage = false;
          } else if (
            event.type === 'content_block_delta' &&
            isRecord(event.delta)
          ) {
            if (
              event.delta.type === 'thinking_delta' &&
              typeof event.delta.thinking === 'string'
            ) {
              accumulatedThinking += event.delta.thinking;
              yield { type: 'thinking_delta', delta: event.delta.thinking };
            } else if (
              event.delta.type === 'text_delta' &&
              typeof event.delta.text === 'string'
            ) {
              streamedTextInCurrentMessage = true;
              accumulatedText += event.delta.text;
              yield { type: 'text_delta', delta: event.delta.text };
            }
          } else if (
            event.type === 'content_block_start' &&
            isRecord(event.content_block) &&
            event.content_block.type === 'tool_use' &&
            typeof event.content_block.id === 'string' &&
            typeof event.content_block.name === 'string'
          ) {
            const toolCallId = event.content_block.id;
            const name = event.content_block.name;
            const input = event.content_block.input;
            const summary = summarizeToolCall(name, input);
            toolCalls.push({
              id: toolCallId,
              name,
              status: 'running',
              summary,
              ...(input !== undefined ? { input } : {}),
            });
            yield {
              type: 'tool_started',
              toolCallId,
              name,
              summary,
              ...(input !== undefined ? { input } : {}),
            };
          }
        } else if (msg.type === 'assistant' && isRecord(msg.message)) {
          const content = msg.message.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (!isRecord(block)) continue;
              if (
                !streamedTextInCurrentMessage &&
                block.type === 'text' &&
                typeof block.text === 'string' &&
                block.text.length > 0
              ) {
                const separator =
                  accumulatedText.length > 0 && !accumulatedText.endsWith('\n')
                    ? '\n\n'
                    : '';
                const delta = separator + block.text;
                accumulatedText += delta;
                yield { type: 'text_delta', delta };
              } else if (
                block.type === 'tool_use' &&
                typeof block.id === 'string' &&
                typeof block.name === 'string'
              ) {
                const input = block.input;
                const summary = summarizeToolCall(block.name, input);
                const idx = toolCalls.findIndex((tc) => tc.id === block.id);
                if (idx !== -1) {
                  const existing = toolCalls[idx]!;
                  const summaryChanged = summary !== existing.summary;
                  toolCalls[idx] = {
                    ...existing,
                    summary,
                    ...(input !== undefined ? { input } : {}),
                  };
                  if (summaryChanged) {
                    yield {
                      type: 'tool_started',
                      toolCallId: existing.id,
                      name: existing.name,
                      summary,
                      ...(input !== undefined ? { input } : {}),
                    };
                  }
                } else {
                  toolCalls.push({
                    id: block.id,
                    name: block.name,
                    status: 'running',
                    summary,
                    ...(input !== undefined ? { input } : {}),
                  });
                  yield {
                    type: 'tool_started',
                    toolCallId: block.id,
                    name: block.name,
                    summary,
                    ...(input !== undefined ? { input } : {}),
                  };
                }
              }
            }
          }
          streamedTextInCurrentMessage = false;
        } else if (msg.type === 'user' && isRecord(msg.message)) {
          const content = msg.message.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (
                !isRecord(block) ||
                block.type !== 'tool_result' ||
                typeof block.tool_use_id !== 'string'
              ) {
                continue;
              }
              const idx = toolCalls.findIndex((tc) => tc.id === block.tool_use_id);
              if (idx === -1) continue;
              const isError = block.is_error === true;
              const rawContent = block.content;
              const output =
                typeof rawContent === 'string'
                  ? rawContent
                  : Array.isArray(rawContent)
                    ? rawContent
                        .filter(
                          (item): item is Record<string, unknown> =>
                            isRecord(item) &&
                            item.type === 'text' &&
                            typeof item.text === 'string',
                        )
                        .map((item) => item.text as string)
                        .join('\n') || rawContent
                    : rawContent;
              const existing = toolCalls[idx]!;
              toolCalls[idx] = {
                ...existing,
                status: isError ? 'error' : 'completed',
                output,
                isError,
              };
              yield {
                type: 'tool_completed',
                toolCallId: existing.id,
                name: existing.name,
                summary: existing.summary,
                ...(existing.input !== undefined ? { input: existing.input } : {}),
                output,
                isError,
              };
            }
          }
        }
      }
      } catch (err) {
        const stopped =
          request.runBudgetGuard?.getBudgetStop() ?? latchedBudgetStop;
        if (!(abortController.signal.aborted && stopped)) {
          throw err;
        }
      }

      const finalBudgetStop =
        request.runBudgetGuard?.getBudgetStop() ?? latchedBudgetStop;
      if (finalBudgetStop) {
        yield {
          type: 'budget_stopped',
          budgetStop: finalBudgetStop,
          ...(queryLocalCostUsd !== undefined
            ? { estimatedCostUsd: queryLocalCostUsd }
            : {}),
        };
        return;
      }

      yield {
        type: 'completed',
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: accumulatedText,
          ...(accumulatedThinking.length > 0
            ? { thinking: accumulatedThinking }
            : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          createdAt: new Date().toISOString(),
        },
        ...(queryLocalCostUsd !== undefined
          ? { estimatedCostUsd: queryLocalCostUsd }
          : {}),
      };
    } finally {
      request.signal?.removeEventListener('abort', onAbort);
      promptStream.close();
      query.close();
    }
  }
}

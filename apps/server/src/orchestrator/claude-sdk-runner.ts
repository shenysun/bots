import { randomUUID } from 'node:crypto';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ToolCallProjection } from '@bots/protocol';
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
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from './types.js';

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
  'Task',
  'KillShell',
  'BashOutput',
] as const;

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
    ...SELF_CONFIG_ALLOWED_MCP_TOOLS,
    ...COMPUTER_READONLY_ALLOWED_MCP_TOOLS,
    ...(webSearchEnabled ? WEB_SEARCH_TOOLS : []),
    ...(executionEnabled ? COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS : []),
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export class ClaudeSdkInferenceRunner implements InferenceRunner {
  constructor(
    private readonly sdkEnv: {
      anthropicApiKey?: string;
      anthropicAuthToken?: string;
      anthropicBaseUrl?: string;
    } = {},
  ) {}

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    request.signal?.addEventListener('abort', onAbort, { once: true });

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

    const options: Options = {
      model: request.model,
      systemPrompt: request.systemPrompt,
      tools: request.bot.webSearchEnabled ? [...WEB_SEARCH_TOOLS] : [],
      disallowedTools: [...request.disallowedTools],
      allowedTools: [...request.allowedTools],
      mcpServers: {
        [SELF_CONFIG_MCP_SERVER_NAME]: request.selfConfigMcpServer,
        [COMPUTER_MCP_SERVER_NAME]: request.computerMcpServer,
      },
      settingSources: [],
      permissionMode: 'dontAsk',
      includePartialMessages: true,
      sessionStore: request.sessionStore,
      cwd: request.claudeConfigDir,
      env,
      abortController,
      ...(request.resumeSessionId ? { resume: request.resumeSessionId } : {}),
    };

    const query = sdk.query({
      prompt: request.userMessage,
      options,
    });

    let emittedSessionId = request.resumeSessionId;
    let accumulatedThinking = '';
    let accumulatedText = '';
    const toolCalls: ToolCallProjection[] = [];

    try {
      for await (const msg of query as AsyncIterable<SDKMessage>) {
        if (
          'session_id' in msg &&
          typeof msg.session_id === 'string' &&
          msg.session_id.length > 0 &&
          msg.session_id !== emittedSessionId
        ) {
          emittedSessionId = msg.session_id;
          yield { type: 'session_id', sessionId: msg.session_id };
        }

        if (msg.type === 'stream_event' && isRecord(msg.event)) {
          const event = msg.event;
          if (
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
          if (Array.isArray(content) && accumulatedText.length === 0) {
            for (const block of content) {
              if (!isRecord(block)) continue;
              if (block.type === 'text' && typeof block.text === 'string') {
                accumulatedText += block.text;
                yield { type: 'text_delta', delta: block.text };
              }
            }
          }
        }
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
      };
    } finally {
      request.signal?.removeEventListener('abort', onAbort);
      query.close();
    }
  }
}

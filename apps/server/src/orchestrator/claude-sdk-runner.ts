import { randomUUID } from 'node:crypto';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ToolCallProjection } from '@bots/protocol';
import { summarizeToolCall } from '../transcript/projection.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from './types.js';

export const HOST_DISALLOWED_TOOLS = [
  'Bash',
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'Glob',
  'Grep',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'TodoWrite',
  'Task',
  'KillShell',
  'BashOutput',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export class ClaudeSdkInferenceRunner implements InferenceRunner {
  constructor(
    private readonly sdkEnv: {
      anthropicApiKey?: string;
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
      ...(this.sdkEnv.anthropicBaseUrl
        ? { ANTHROPIC_BASE_URL: this.sdkEnv.anthropicBaseUrl }
        : {}),
    };

    const options: Options = {
      model: request.model,
      systemPrompt: request.systemPrompt,
      tools: [],
      disallowedTools: [...HOST_DISALLOWED_TOOLS],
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

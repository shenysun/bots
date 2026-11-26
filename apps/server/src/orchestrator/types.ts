import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import type {
  BotDto,
  ExecutionApprovalCategory,
  ExecutionApprovalOutcome,
  ThreadMessageDto,
} from '@bots/protocol';
import type { ExecutionTargetToolDispatcher } from '../mcp/execution-target-mcp.js';
import type { SelfConfigToolDispatcher } from '../mcp/self-config-mcp.js';
import type { BotsSessionStore } from '../transcript/session-store.js';

export type InferenceStreamEvent =
  | { type: 'session_id'; sessionId: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | {
      type: 'tool_started';
      toolCallId: string;
      name: string;
      summary: string;
      input?: unknown;
    }
  | {
      type: 'tool_approval_requested';
      toolCallId: string;
      approvalId: string;
      category: ExecutionApprovalCategory;
      machineId: string;
      machineLabel: string;
      toolName: string;
      summary: string;
      input?: unknown;
      expiresAt: string;
    }
  | {
      type: 'tool_approval_resolved';
      toolCallId: string;
      approvalId: string;
      outcome: ExecutionApprovalOutcome;
    }
  | {
      type: 'tool_completed';
      toolCallId: string;
      name: string;
      summary: string;
      output?: unknown;
      isError?: boolean;
    }
  | { type: 'completed'; message: ThreadMessageDto };

export interface InferenceRunRequest {
  threadId: string;
  bot: BotDto;
  userMessage: string;
  systemPrompt: string;
  model: string;
  resumeSessionId: string | null;
  claudeConfigDir: string;
  sessionStore: BotsSessionStore;
  disallowedTools: readonly string[];
  allowedTools: readonly string[];
  selfConfigMcpServer: McpSdkServerConfigWithInstance;
  selfConfigTools: SelfConfigToolDispatcher;
  executionTargetMcpServer?: McpSdkServerConfigWithInstance;
  executionTargetTools?: ExecutionTargetToolDispatcher;
  signal?: AbortSignal;
}

export interface InferenceRunner {
  runTurn(request: InferenceRunRequest): AsyncIterable<InferenceStreamEvent>;
}

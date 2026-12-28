import type {
  CanUseTool,
  McpHttpServerConfig,
  McpSSEServerConfig,
  McpSdkServerConfigWithInstance,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  BotDto,
  ChatMessageDto,
  DestructiveActionPreview,
  ExecutionApprovalCategory,
  ExecutionApprovalOutcome,
  ExecutionTargetRef,
  RunBudgetStopInfo,
  SubagentTaskProjection,
  TaintSource,
} from '@bots/protocol';
import type { ArtifactToolDispatcher } from '../mcp/artifact-mcp.js';
import type { ComputerToolDispatcher } from '../mcp/computer-mcp.js';
import type { SelfConfigToolDispatcher } from '../mcp/self-config-mcp.js';
import type { BotsSessionStore } from '../transcript/session-store.js';
import type { RunBudgetGuard } from './run-budget-guard.js';

export type InferenceStreamEvent =
  | { type: 'session_id'; sessionId: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'progress'; statusText: string }
  | { type: 'subagent_updated'; task: SubagentTaskProjection }
  | { type: 'text_delta'; delta: string }
  | {
      type: 'tool_started';
      toolCallId: string;
      name: string;
      summary: string;
      input?: unknown;
      startedAt?: string;
      executionTarget?: ExecutionTargetRef;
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
      taintSource?: TaintSource;
      secretNames?: readonly string[];
      destructivePreview?: DestructiveActionPreview;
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
      input?: unknown;
      output?: unknown;
      isError?: boolean;
      completedAt?: string;
      durationMs?: number;
      executionTarget?: ExecutionTargetRef;
    }
  | {
      type: 'budget_stopped';
      budgetStop: RunBudgetStopInfo;
      estimatedCostUsd?: number;
    }
  | {
      type: 'completed';
      message: ChatMessageDto;
      estimatedCostUsd?: number;
    };

export type ImageMediaType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/gif'
  | 'image/webp';

export type UserContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image';
      readonly source: {
        readonly type: 'base64';
        readonly media_type: ImageMediaType;
        readonly data: string;
      };
    };

export interface InferenceRunRequest {
  sessionId: string;
  bot: BotDto;
  userMessage: string;
  userContentBlocks?: readonly UserContentBlock[];
  systemPrompt: string;
  model: string;
  resumeSessionId: string | null;
  claudeConfigDir: string;
  sessionStore: BotsSessionStore;
  disallowedTools: readonly string[];
  allowedTools: readonly string[];
  selfConfigMcpServer: McpSdkServerConfigWithInstance;
  selfConfigTools: SelfConfigToolDispatcher;
  computerMcpServer: McpSdkServerConfigWithInstance;
  computerTools: ComputerToolDispatcher;
  artifactMcpServer?: McpSdkServerConfigWithInstance;
  artifactTools?: ArtifactToolDispatcher;
  externalMcpServers?: Record<string, McpHttpServerConfig | McpSSEServerConfig>;
  mountedSkillSlugs?: readonly string[];
  canUseTool?: CanUseTool;
  runBudgetGuard?: RunBudgetGuard;
  maxBudgetUsd?: number | null;
  budgetApprovalTimeoutMs?: number;
  onExternalContentRead?: (source: TaintSource) => void;
  signal?: AbortSignal;
}

/** Immediate approval alert payload fired on every requested approval. */
export interface ApprovalAlertNotice {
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
  readonly secretNames?: readonly string[];
}

export interface InferenceRunner {
  runTurn(request: InferenceRunRequest): AsyncIterable<InferenceStreamEvent>;
}

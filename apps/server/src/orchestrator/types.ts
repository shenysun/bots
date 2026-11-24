import type { ThreadMessageDto } from '@bots/protocol';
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
  userMessage: string;
  systemPrompt: string;
  model: string;
  resumeSessionId: string | null;
  claudeConfigDir: string;
  sessionStore: BotsSessionStore;
  signal?: AbortSignal;
}

export interface InferenceRunner {
  runTurn(request: InferenceRunRequest): AsyncIterable<InferenceStreamEvent>;
}

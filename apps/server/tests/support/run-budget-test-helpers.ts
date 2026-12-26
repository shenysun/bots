import type {
  HookCallback,
  HookInput,
  Options,
  Query,
  SDKMessage,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import type { WsEventFrame } from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import { vi } from 'vitest';
import type { SdkQueryFn } from '../../src/orchestrator/claude-sdk-runner.js';
import {
  HOST_TRANSCRIPT_PROJECT_KEY,
  type BotsSessionStore,
} from '../../src/transcript/session-store.js';
import type { WsConnectionRegistry } from '../../src/ws/connection.js';

export interface CapturedEvent {
  readonly event: string;
  readonly payload: Record<string, unknown>;
}

export const silentLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  fatal: vi.fn(),
  trace: vi.fn(),
  child: () => silentLogger,
} as unknown as FastifyBaseLogger;

export function createCapturingRegistry() {
  const frames: CapturedEvent[] = [];
  const registry = {
    broadcastFrame: (_userId: string, frame: WsEventFrame) => {
      frames.push({
        event: frame.event,
        payload: frame.payload as Record<string, unknown>,
      });
    },
    broadcastToUser: (_userId: string, event: string, payload: unknown) => {
      frames.push({ event, payload: payload as Record<string, unknown> });
    },
  } as unknown as WsConnectionRegistry;
  return { registry, frames };
}

export function makeFakeQuery(
  generator: (options: Options) => AsyncGenerator<SDKMessage, void, unknown>,
): SdkQueryFn {
  return (({ options }: { options?: Options }) => {
    const inner = generator(options ?? {});
    const iterator = inner[Symbol.asyncIterator]();
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => iterator.next(),
        return: () => iterator.return(undefined),
      }),
      close: () => {
        void iterator.return(undefined);
      },
    } as unknown as Query;
  }) as unknown as SdkQueryFn;
}

export async function callPreToolHook(
  options: Options,
  input: {
    sessionId: string;
    toolName: string;
    toolInput: unknown;
    toolUseId: string;
    agentId?: string;
  },
) {
  const hook = options.hooks?.PreToolUse?.[0]?.hooks[0] as
    | HookCallback
    | undefined;
  if (!hook) return { continue: true };
  return hook(
    {
      session_id: input.sessionId,
      transcript_path: '/tmp/t.jsonl',
      cwd: options.cwd ?? '/tmp',
      hook_event_name: 'PreToolUse',
      tool_name: input.toolName,
      tool_input: input.toolInput,
      tool_use_id: input.toolUseId,
      ...(input.agentId ? { agent_id: input.agentId } : {}),
    } as HookInput,
    input.toolUseId,
    { signal: options.abortController?.signal ?? new AbortController().signal },
  );
}

export async function callPostToolHook(
  options: Options,
  input: {
    sessionId: string;
    toolName: string;
    toolUseId: string;
    isError?: boolean;
  },
) {
  const eventName = input.isError ? 'PostToolUseFailure' : 'PostToolUse';
  const hook = options.hooks?.[eventName]?.[0]?.hooks[0] as
    | HookCallback
    | undefined;
  if (!hook) return { continue: true };
  return hook(
    {
      session_id: input.sessionId,
      transcript_path: '/tmp/t.jsonl',
      cwd: options.cwd ?? '/tmp',
      hook_event_name: eventName,
      tool_name: input.toolName,
      tool_input: {},
      tool_use_id: input.toolUseId,
      ...(input.isError ? { error: 'boom' } : { tool_response: 'ok' }),
    } as HookInput,
    input.toolUseId,
    { signal: options.abortController?.signal ?? new AbortController().signal },
  );
}

export async function appendStore(
  options: Options,
  sessionId: string,
  entries: SessionStoreEntry[],
) {
  const store = options.sessionStore as BotsSessionStore | undefined;
  if (!store) return;
  await store.append(
    { projectKey: HOST_TRANSCRIPT_PROJECT_KEY, sessionId },
    entries,
  );
}

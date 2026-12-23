import { randomUUID } from 'node:crypto';
import type { ChatMessageDto } from '@bots/protocol';
import {
  HOST_TRANSCRIPT_PROJECT_KEY,
  type InferenceRunRequest,
  type InferenceRunner,
  type InferenceStreamEvent,
  type SessionStoreEntry,
} from '@bots/server/testing';

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('The turn was aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('The turn was aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function splitIntoChunks(text: string, chunkCount = 3): readonly string[] {
  if (text.length <= chunkCount) {
    return [text];
  }
  const size = Math.ceil(text.length / chunkCount);
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

interface PersistedToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  readonly outputText: string;
  readonly isError: boolean;
}

async function persistTurn(
  request: InferenceRunRequest,
  sdkSessionId: string,
  replyText: string,
  toolCall?: PersistedToolCall,
): Promise<ChatMessageDto> {
  const timestamp = new Date().toISOString();
  const messageId = randomUUID();

  const assistantBlocks: Array<Record<string, unknown>> = [];
  if (toolCall) {
    assistantBlocks.push({
      type: 'tool_use',
      id: toolCall.id,
      name: toolCall.name,
      input: toolCall.input,
    });
  }
  assistantBlocks.push({ type: 'text', text: replyText });

  const entries: SessionStoreEntry[] = [
    {
      type: 'user',
      uuid: randomUUID(),
      timestamp,
      message: { role: 'user', content: request.userMessage },
    },
    {
      type: 'assistant',
      uuid: messageId,
      timestamp,
      message: { role: 'assistant', content: assistantBlocks },
    },
  ];

  if (toolCall) {
    entries.push({
      type: 'user',
      uuid: randomUUID(),
      timestamp,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: toolCall.id,
            content: toolCall.outputText,
            is_error: toolCall.isError,
          },
        ],
      },
    });
  }

  await request.sessionStore.append(
    { projectKey: HOST_TRANSCRIPT_PROJECT_KEY, sessionId: sdkSessionId },
    entries,
  );

  return {
    id: messageId,
    role: 'assistant',
    content: replyText,
    createdAt: timestamp,
  };
}

function splitFirstPipe(raw: string): readonly [string, string] {
  const idx = raw.indexOf('|');
  if (idx === -1) {
    return [raw.trim(), ''];
  }
  return [raw.slice(0, idx).trim(), raw.slice(idx + 1).trim()];
}

const ROUTINE_META_PREFIX_RE = /^<bots_routine\s+meta="[^"]+"\s*\/>\r?\n?/;

function stripRoutineTagForReply(message: string): string {
  return message.replace(ROUTINE_META_PREFIX_RE, '').trim();
}

function parseDirective(message: string): {
  readonly kind: 'shell' | 'artifact' | 'routine-webhook' | 'default';
  readonly arg: string;
} {
  const trimmed = stripRoutineTagForReply(message.trim());
  const shellMatch = /^\[e2e:shell\]\s+(.+)$/is.exec(trimmed);
  if (shellMatch?.[1]) {
    return { kind: 'shell', arg: shellMatch[1].trim() };
  }
  const artifactMatch = /^\[e2e:artifact\]\s*(.*)$/is.exec(trimmed);
  if (artifactMatch) {
    return { kind: 'artifact', arg: (artifactMatch[1] ?? '').trim() };
  }
  const routineMatch = /^\[e2e:routine-webhook\]\s*(.*)$/is.exec(trimmed);
  if (routineMatch) {
    return { kind: 'routine-webhook', arg: (routineMatch[1] ?? '').trim() };
  }
  return { kind: 'default', arg: trimmed };
}

/**
 * Deterministic InferenceRunner for real-stack E2E tests.
 * Exercises real SessionOrchestrator, SessionStore, ApprovalCoordinator,
 * Machine Bridge, Artifact, and Routine dispatchers without external LLM calls.
 */
export class ScriptedInferenceRunner implements InferenceRunner {
  constructor(private readonly chunkDelayMs = 20) {}

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    const sdkSessionId = request.resumeSessionId ?? randomUUID();
    yield { type: 'session_id', sessionId: sdkSessionId };

    const directive = parseDirective(request.userMessage);
    let replyText: string;
    let persistedTool: PersistedToolCall | undefined;

    if (directive.kind === 'shell') {
      const toolCallId = `call-${randomUUID().slice(0, 8)}`;
      const input = { command: directive.arg };
      yield {
        type: 'tool_started',
        toolCallId,
        name: 'shell',
        summary: `shell: ${directive.arg}`,
        input,
      };
      const result = await request.computerTools.invoke('shell', input);
      const outputText = JSON.stringify(result);
      yield {
        type: 'tool_completed',
        toolCallId,
        name: 'shell',
        summary: `shell: ${directive.arg}`,
        output: result,
        isError: !result.ok,
      };
      persistedTool = {
        id: toolCallId,
        name: 'shell',
        input,
        outputText,
        isError: !result.ok,
      };
      replyText = result.ok
        ? `Shell executed: ${JSON.stringify(result.data ?? {})}`
        : `Shell failed (${result.code}): ${result.message}`;
    } else if (directive.kind === 'artifact' && request.artifactTools) {
      const [rawTitle, rawContent] = splitFirstPipe(directive.arg);
      const title = rawTitle || 'E2E Demo Artifact';
      const content =
        rawContent ||
        `<!doctype html><html><body><h1 data-e2e-artifact="true">${title}</h1></body></html>`;
      const toolCallId = `call-${randomUUID().slice(0, 8)}`;
      const input = { title, kind: 'html' as const, content, pin: false };
      yield {
        type: 'tool_started',
        toolCallId,
        name: 'mcp__artifacts__artifact_create',
        summary: `artifact_create: ${title}`,
        input,
      };
      const result = await request.artifactTools.invoke('artifact_create', input);
      const outputText = JSON.stringify(result);
      yield {
        type: 'tool_completed',
        toolCallId,
        name: 'mcp__artifacts__artifact_create',
        summary: `artifact_create: ${title}`,
        output: outputText,
        isError: !result.ok,
      };
      persistedTool = {
        id: toolCallId,
        name: 'mcp__artifacts__artifact_create',
        input,
        outputText,
        isError: !result.ok,
      };
      replyText = result.ok
        ? `Created artifact "${title}".`
        : `Artifact creation failed: ${result.message}`;
    } else if (directive.kind === 'routine-webhook') {
      const [rawName, rawPrompt] = splitFirstPipe(directive.arg);
      const name = rawName || 'E2E Webhook Routine';
      const prompt = rawPrompt || 'Summarize incoming webhook payload.';
      const toolCallId = `call-${randomUUID().slice(0, 8)}`;
      const input = { name, prompt, triggerKind: 'webhook' as const };
      yield {
        type: 'tool_started',
        toolCallId,
        name: 'create_routine',
        summary: `create_routine: ${name}`,
        input,
      };
      const result = await request.selfConfigTools.invoke('create_routine', input);
      const outputText = JSON.stringify({
        ok: result.ok,
        code: result.code,
        message: result.message,
      });
      yield {
        type: 'tool_completed',
        toolCallId,
        name: 'create_routine',
        summary: `create_routine: ${name}`,
        output: outputText,
        isError: !result.ok,
      };
      persistedTool = {
        id: toolCallId,
        name: 'create_routine',
        input,
        outputText,
        isError: !result.ok,
      };
      replyText = result.ok
        ? `Created webhook routine "${name}".`
        : `Routine creation failed: ${result.message}`;
    } else {
      yield { type: 'thinking_delta', delta: 'Preparing deterministic reply…' };
      await sleep(this.chunkDelayMs, request.signal);
      replyText = `Scripted reply to: ${directive.arg}`;
    }

    for (const chunk of splitIntoChunks(replyText, 3)) {
      await sleep(this.chunkDelayMs, request.signal);
      yield { type: 'text_delta', delta: chunk };
    }

    const message = await persistTurn(
      request,
      sdkSessionId,
      replyText,
      persistedTool,
    );
    yield { type: 'completed', message };
  }
}
